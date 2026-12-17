import test from "node:test";
import assert from "node:assert/strict";
import { extractBlobPathnames, findOrphans } from "../scripts/audit-orphaned-blobs.mjs";

const HOST = "https://abc123.public.blob.vercel-storage.com";
const blob = (pathname, size = 100) => ({ pathname, size });

test("extractBlobPathnames finds blob URLs anywhere in nested data, ignoring other hosts", () => {
  const doc = {
    posts: [
      { image: `${HOST}/planner/a.jpg`, carousel: [`${HOST}/planner/b.png`, "https://scontent.cdninstagram.com/x.jpg"], cover: { url: `${HOST}/planner/c.jpg?v=2` } }
    ],
    scratch: [{ image: `${HOST}/planner/d.webp` }],
    note: `see ${HOST}/planner/e.jpg for the shot`
  };
  assert.deepEqual([...extractBlobPathnames(doc)].sort(), ["planner/a.jpg", "planner/b.png", "planner/c.jpg", "planner/d.webp", "planner/e.jpg"]);
});

test("extractBlobPathnames also counts thumbnail URLs and decodes encoded names", () => {
  const refs = extractBlobPathnames({ x: `${HOST}/planner/thumbs/a.jpg`, y: `${HOST}/planner/my%20file.jpg` });
  assert.ok(refs.has("planner/thumbs/a.jpg"));
  assert.ok(refs.has("planner/my file.jpg"));
});

test("referenced originals and their thumbnails are not orphans", () => {
  const blobs = [blob("planner/a.jpg"), blob("planner/thumbs/a.jpg", 10)];
  const result = findOrphans(blobs, new Set(["planner/a.jpg"]));
  assert.equal(result.orphans.length, 0);
  assert.equal(result.referencedCount, 2);
});

test("unreferenced originals are orphans, and so are their thumbnails", () => {
  const blobs = [blob("planner/a.jpg", 500), blob("planner/thumbs/a.jpg", 20), blob("planner/b.mp4", 3000)];
  const result = findOrphans(blobs, new Set());
  assert.deepEqual(result.orphans.map(item => item.pathname).sort(), ["planner/a.jpg", "planner/b.mp4", "planner/thumbs/a.jpg"]);
  assert.equal(result.orphanBytes, 3520);
});

test("a thumbnail whose original is gone but whose original name is referenced is kept", () => {
  const result = findOrphans([blob("planner/thumbs/a.jpg", 20)], new Set(["planner/a.png"]));
  assert.equal(result.orphans.length, 0);
});

test("a thumbnail with no original anywhere and no reference is an orphan", () => {
  const result = findOrphans([blob("planner/thumbs/z.jpg", 20)], new Set());
  assert.deepEqual(result.orphans.map(item => item.pathname), ["planner/thumbs/z.jpg"]);
});

test("blobs outside planner/ are reported separately, never as orphans", () => {
  const result = findOrphans([blob("other/x.jpg", 40), blob("planner/a.jpg")], new Set(["planner/a.jpg"]));
  assert.equal(result.orphans.length, 0);
  assert.deepEqual(result.outside.map(item => item.pathname), ["other/x.jpg"]);
});

test("summarizes referenced bytes and orphan bytes", () => {
  const result = findOrphans([blob("planner/a.jpg", 100), blob("planner/b.jpg", 200)], new Set(["planner/a.jpg"]));
  assert.equal(result.referencedBytes, 100);
  assert.equal(result.orphanBytes, 200);
});

import { selectForDeletion, backupPathFor } from "../scripts/audit-orphaned-blobs.mjs";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-11-29T12:00:00Z");
const aged = (pathname, daysOld, size = 100) => ({ pathname, size, uploadedAt: new Date(NOW - daysOld * DAY).toISOString() });

test("selectForDeletion keeps orphans younger than the minimum age", () => {
  const picked = selectForDeletion([aged("planner/old.jpg", 40), aged("planner/new.jpg", 3)], { minAgeDays: 21, now: NOW });
  assert.deepEqual(picked.map(item => item.pathname), ["planner/old.jpg"]);
});

test("selectForDeletion treats a missing or invalid upload date as too new", () => {
  const picked = selectForDeletion([{ pathname: "planner/x.jpg", size: 1 }, { pathname: "planner/y.jpg", size: 1, uploadedAt: "nonsense" }], { minAgeDays: 21, now: NOW });
  assert.equal(picked.length, 0);
});

test("selectForDeletion honors a limit, oldest first", () => {
  const picked = selectForDeletion([aged("planner/a.jpg", 30), aged("planner/b.jpg", 90), aged("planner/c.jpg", 60)], { minAgeDays: 21, now: NOW, limit: 2 });
  assert.deepEqual(picked.map(item => item.pathname), ["planner/b.jpg", "planner/c.jpg"]);
});

test("backupPathFor keeps the planner/ layout under the backup folder and refuses path escapes", () => {
  assert.equal(backupPathFor("/tmp/bk", "planner/a.jpg"), "/tmp/bk/planner/a.jpg");
  assert.throws(() => backupPathFor("/tmp/bk", "planner/../../etc/passwd"));
});
