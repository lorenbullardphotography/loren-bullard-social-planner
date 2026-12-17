#!/usr/bin/env node
// Read-only audit: which Blob files does nothing in the planner point to?
//
//   node --env-file=.env scripts/audit-orphaned-blobs.mjs --refs planner.json
//
// --refs is a JSON file holding the planner document (the /api/planner
// response, saved from a signed-in browser). Every blob URL found anywhere in
// it counts as referenced. Without --delete the script only lists blobs.
//
// Cleanup (irreversible, so every guard is on by default):
//   ... --refs planner.json --backup ./blob-backup                # dry run: what would go
//   ... --refs planner.json --backup ./blob-backup --delete       # download, then delete
//   --min-age-days N   keep orphans uploaded in the last N days (default 21)
//   --limit N          delete at most N files, oldest first
// A file is deleted only after its backup was written; a manifest of every
// deletion is saved next to the backup.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { thumbKeyFor } from "../lib/thumbnail-urls.mjs";

const BLOB_URL = /https?:\/\/[a-z0-9-]+\.public\.blob\.vercel-storage\.com\/[^\s"'<>)]+/gi;
const THUMB_PREFIX = "planner/thumbs/";

function pathnameOf(url) {
  try {
    return decodeURIComponent(new URL(url).pathname.replace(/^\//, ""));
  } catch {
    return "";
  }
}

export function extractBlobPathnames(doc) {
  const found = new Set();
  const visit = value => {
    if (typeof value === "string") {
      for (const match of value.match(BLOB_URL) || []) {
        const pathname = pathnameOf(match);
        if (pathname) found.add(pathname);
      }
    } else if (Array.isArray(value)) {
      value.forEach(visit);
    } else if (value && typeof value === "object") {
      Object.values(value).forEach(visit);
    }
  };
  visit(doc);
  return found;
}

export function findOrphans(blobs, referenced) {
  const keptThumbs = new Set([...referenced].map(thumbKeyFor).filter(Boolean));
  const orphans = [];
  const outside = [];
  let referencedCount = 0;
  let referencedBytes = 0;
  for (const blob of blobs) {
    if (!blob.pathname.startsWith("planner/")) { outside.push(blob); continue; }
    const kept = blob.pathname.startsWith(THUMB_PREFIX)
      ? referenced.has(blob.pathname) || keptThumbs.has(blob.pathname)
      : referenced.has(blob.pathname);
    if (kept) { referencedCount++; referencedBytes += blob.size; } else orphans.push(blob);
  }
  const orphanBytes = orphans.reduce((sum, blob) => sum + blob.size, 0);
  return { orphans, outside, referencedCount, referencedBytes, orphanBytes };
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function selectForDeletion(orphans, { minAgeDays = 21, now = Date.now(), limit = Infinity } = {}) {
  const cutoff = now - minAgeDays * DAY_MS;
  return orphans
    .map(blob => ({ blob, uploaded: Date.parse(blob.uploadedAt) }))
    .filter(item => Number.isFinite(item.uploaded) && item.uploaded <= cutoff)
    .sort((a, b) => a.uploaded - b.uploaded)
    .slice(0, limit)
    .map(item => item.blob);
}

export function backupPathFor(backupDir, pathname) {
  const root = path.resolve(backupDir);
  const target = path.resolve(root, pathname);
  if (target !== root && !target.startsWith(root + path.sep)) throw new Error(`Refusing unsafe path: ${pathname}`);
  return target;
}

async function listAll(client) {
  const blobs = [];
  let cursor;
  do {
    const page = await client.list(cursor ? { cursor } : {});
    blobs.push(...page.blobs);
    cursor = page.hasMore ? page.cursor : null;
  } while (cursor);
  return blobs;
}

const mb = bytes => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

function option(argv, name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

async function main(argv) {
  const refsFile = option(argv, "--refs");
  if (!refsFile) throw new Error("Pass --refs <planner.json> (the /api/planner response).");
  if (!process.env.BLOB_READ_WRITE_TOKEN) throw new Error("BLOB_READ_WRITE_TOKEN is not set.");
  const doDelete = argv.includes("--delete");
  const backupDir = option(argv, "--backup");
  const minAgeDays = option(argv, "--min-age-days") === undefined ? 21 : Number(option(argv, "--min-age-days"));
  const limit = option(argv, "--limit") === undefined ? Infinity : Math.max(1, Number(option(argv, "--limit")) || 0);
  if (!Number.isFinite(minAgeDays) || minAgeDays < 0) throw new Error("--min-age-days must be a number of days.");
  if (doDelete && !backupDir) throw new Error("--delete requires --backup <folder>: deletions cannot be undone.");

  const referenced = extractBlobPathnames(JSON.parse(fs.readFileSync(refsFile, "utf8")));
  if (referenced.size === 0) throw new Error("No blob URLs found in --refs; refusing to treat everything as orphaned.");
  const client = await import("@vercel/blob");
  const blobs = await listAll(client);
  const result = findOrphans(blobs, referenced);
  console.log(`${blobs.length} blob(s) in the store, ${referenced.size} referenced by the planner.`);
  console.log(`Referenced: ${result.referencedCount} file(s), ${mb(result.referencedBytes)}.`);
  console.log(`Orphaned:   ${result.orphans.length} file(s), ${mb(result.orphanBytes)}.`);
  if (result.outside.length) console.log(`Outside planner/: ${result.outside.length} file(s), ${mb(result.outside.reduce((s, b) => s + b.size, 0))} (not counted).`);

  const doomed = selectForDeletion(result.orphans, { minAgeDays, limit });
  const doomedBytes = doomed.reduce((sum, blob) => sum + blob.size, 0);
  console.log(`Eligible for cleanup (older than ${minAgeDays} days${Number.isFinite(limit) ? `, first ${limit}` : ""}): ${doomed.length} file(s), ${mb(doomedBytes)}.`);
  for (const blob of [...doomed].sort((a, b) => b.size - a.size).slice(0, 15)) {
    console.log(`  ${(blob.size / 1024).toFixed(0).padStart(7)} KB  ${blob.pathname}  (${new Date(blob.uploadedAt).toISOString().slice(0, 10)})`);
  }
  if (!doDelete) { console.log("Dry run: nothing was deleted. Add --delete (with --backup) to clean up."); return; }

  fs.mkdirSync(backupDir, { recursive: true });
  const manifest = [];
  let failed = 0;
  for (const blob of doomed) {
    try {
      const response = await fetch(blob.url);
      if (!response.ok) throw new Error(`backup download failed (${response.status})`);
      const target = backupPathFor(backupDir, blob.pathname);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, Buffer.from(await response.arrayBuffer()));
      await client.del(blob.url);
      manifest.push({ pathname: blob.pathname, size: blob.size, uploadedAt: blob.uploadedAt, deletedAt: new Date().toISOString() });
      console.log(`deleted ${blob.pathname}`);
    } catch (error) {
      failed++;
      console.error(`SKIP ${blob.pathname}: ${error.message}`);
    }
  }
  const manifestPath = path.join(backupDir, `deleted-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  console.log(`Done: ${manifest.length} deleted (${mb(manifest.reduce((s, b) => s + b.size, 0))}), ${failed} skipped. Manifest: ${manifestPath}`);
  if (failed) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exit(1); });
}
