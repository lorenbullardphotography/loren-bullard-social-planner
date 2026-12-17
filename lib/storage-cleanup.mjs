// Decides which stored files nothing uses anymore. Pure functions: callers
// supply the blob listing and the sets of paths that are in use.
import { thumbKeyFor } from "./thumbnail-urls.mjs";

const BLOB_URL = /https?:\/\/[a-z0-9-]+\.public\.blob\.vercel-storage\.com\/[^\s"'<>)]+/gi;
const ASSET_PREFIX = "planner/";
const THUMB_PREFIX = "planner/thumbs/";
const DAY_MS = 24 * 60 * 60 * 1000;

function pathnameOf(url) {
  try {
    return decodeURIComponent(new URL(url).pathname.replace(/^\//, ""));
  } catch {
    return "";
  }
}

// Every blob URL found anywhere inside `doc` (nested objects, arrays, text).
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

// Original audit: blobs under planner/ that nothing in `referenced` points to.
export function findOrphans(blobs, referenced) {
  const keptThumbs = new Set([...referenced].map(thumbKeyFor).filter(Boolean));
  const orphans = [];
  const outside = [];
  let referencedCount = 0;
  let referencedBytes = 0;
  for (const blob of blobs) {
    if (!blob.pathname.startsWith(ASSET_PREFIX)) { outside.push(blob); continue; }
    const kept = blob.pathname.startsWith(THUMB_PREFIX)
      ? referenced.has(blob.pathname) || keptThumbs.has(blob.pathname)
      : referenced.has(blob.pathname);
    if (kept) { referencedCount++; referencedBytes += blob.size; } else orphans.push(blob);
  }
  const orphanBytes = orphans.reduce((sum, blob) => sum + blob.size, 0);
  return { orphans, outside, referencedCount, referencedBytes, orphanBytes };
}

const fileOf = blob => ({ pathname: blob.pathname, size: Number(blob.size) || 0, url: blob.url });

function category(groups) {
  const sorted = [...groups].sort((a, b) => b.bytes - a.bytes || a.id.localeCompare(b.id));
  return {
    groups: sorted,
    fileCount: sorted.reduce((sum, group) => sum + group.files.length, 0),
    bytes: sorted.reduce((sum, group) => sum + group.bytes, 0)
  };
}

// Sorts the store into "leftovers" (unused, old enough), "posted" (used only
// by published posts) and a count of unused files that are still too new.
// A group is an original plus its thumbnail; a thumbnail with no original is
// its own group. In-use files (live or recently deleted items) are never offered.
export function classifyStorage({ blobs, liveRefs, postedRefs, heldRefs, now, minAgeDays = 7 }) {
  const keep = new Set([...liveRefs, ...heldRefs]);
  const keepThumbs = new Set([...keep].map(thumbKeyFor).filter(Boolean));
  const postedThumbs = new Set([...postedRefs].map(thumbKeyFor).filter(Boolean));

  const managed = blobs.filter(blob => blob.pathname.startsWith(ASSET_PREFIX));
  const thumbs = new Map(managed.filter(blob => blob.pathname.startsWith(THUMB_PREFIX)).map(blob => [blob.pathname, blob]));
  const claimedThumbs = new Set();
  const units = [];
  for (const blob of managed) {
    if (blob.pathname.startsWith(THUMB_PREFIX)) continue;
    const thumbPath = thumbKeyFor(blob.pathname);
    const thumb = thumbs.get(thumbPath);
    if (thumb && !claimedThumbs.has(thumbPath)) claimedThumbs.add(thumbPath);
    units.push({ original: blob, thumb: thumb && claimedThumbs.has(thumbPath) ? thumb : null, thumbPath });
  }
  for (const [thumbPath, thumb] of thumbs) {
    if (!claimedThumbs.has(thumbPath)) units.push({ original: null, thumb, thumbPath });
  }

  const leftovers = [];
  const posted = [];
  let heldBackCount = 0;
  const cutoff = now - minAgeDays * DAY_MS;
  for (const { original, thumb, thumbPath } of units) {
    const primary = original || thumb;
    const inUse = (original && keep.has(original.pathname)) || keep.has(thumbPath) || keepThumbs.has(thumbPath);
    if (inUse) continue;
    const files = [original, thumb].filter(Boolean).map(fileOf);
    const uploaded = new Date(primary.uploadedAt).getTime();
    const group = {
      id: primary.pathname,
      files,
      bytes: files.reduce((sum, file) => sum + file.size, 0),
      previewUrl: (thumb || original).url,
      uploadedAt: Number.isFinite(uploaded) ? new Date(uploaded).toISOString() : ""
    };
    const isPosted = (original && postedRefs.has(original.pathname)) || postedRefs.has(thumbPath) || postedThumbs.has(thumbPath);
    if (isPosted) { posted.push(group); continue; }
    if (!Number.isFinite(uploaded) || uploaded > cutoff) { heldBackCount++; continue; }
    leftovers.push(group);
  }
  return { leftovers: category(leftovers), posted: category(posted), heldBackCount };
}
