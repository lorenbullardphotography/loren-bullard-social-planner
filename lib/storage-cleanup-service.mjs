// Scans the store for unused files and deletes the ones a person picks.
// Everything that touches storage is injected so this can be tested without
// Vercel Blob or the database.
import { classifyStorage } from "./storage-cleanup.mjs";

const CATEGORIES = new Set(["leftovers", "posted"]);
const BATCH_SIZE = 100;
const SAFETY_MAX_OFFERED_SHARE = 0.8;
// Every blob under the prefix, following Blob's cursor pagination.
export async function listAllBlobs(client, prefix = "planner/") {
  const blobs = [];
  let cursor;
  do {
    const page = await client.list({ prefix, ...(cursor ? { cursor } : {}) });
    blobs.push(...(page.blobs || []));
    cursor = page.hasMore ? page.cursor : null;
  } while (cursor);
  return blobs;
}

const emptyCategory = () => ({ groups: [], fileCount: 0, bytes: 0 });

export function createStorageCleanup({
  listBlobs, deleteBlobs, readReferences, clearPostedPictures,
  now = Date.now, onChanged = () => {}, configured = () => true, cacheMs = 600000, maxOfferedShare = SAFETY_MAX_OFFERED_SHARE
}) {
  let cached = null;

  async function scanFresh() {
    const [blobs, refs] = await Promise.all([listBlobs(), readReferences()]);
    // Safety net: if the planner data we compare against looks empty or
    // wrong (a misconfigured environment), everything would look unused.
    // Refuse rather than offer a store's worth of files.
    const live = refs.liveRefs?.size || 0;
    const posted = refs.postedRefs?.size || 0;
    const held = refs.heldRefs?.size || 0;
    if (blobs.length > 0 && live + posted + held === 0) {
      throw new Error("Safety check: no pictures are in use according to the planner, so nothing will be offered.");
    }
    const result = classifyStorage({ blobs, ...refs, now: now() });
    const offered = result.leftovers.fileCount + result.posted.fileCount;
    if (blobs.length >= 20 && offered / blobs.length > maxOfferedShare) {
      throw new Error("Safety check: too much of the store looks unused, so nothing will be offered.");
    }
    // `existing` stays private: it lets clean() tell "already gone" from "refused".
    return { configured: true, ...result, scannedAt: new Date(now()).toISOString(), existing: new Set(blobs.map(blob => blob.pathname)) };
  }

  const publicScan = ({ existing, ...rest }) => rest;

  async function scan({ force = false } = {}) {
    if (!configured()) {
      return { configured: false, leftovers: emptyCategory(), posted: emptyCategory(), heldBackCount: 0, scannedAt: new Date(now()).toISOString() };
    }
    if (!force && cached && now() - cached.at < cacheMs) return cached.result;
    const result = publicScan(await scanFresh());
    cached = { at: now(), result };
    return result;
  }

  // Deletes the picked groups. Always re-scans first and only deletes ids that
  // are still in the requested category, so a file that has become in use
  // since the screen loaded is refused.
  async function clean({ category, ids, actor }) {
    if (!CATEGORIES.has(category)) throw new Error("Unknown category");
    if (!Array.isArray(ids)) throw new Error("ids must be an array");
    const wanted = [...new Set(ids.map(String))];
    if (!configured()) return { deleted: 0, freedBytes: 0, failed: wanted };

    const fresh = await scanFresh();
    cached = { at: now(), result: publicScan(fresh) };
    const byId = new Map(fresh[category].groups.map(group => [group.id, group]));
    // An id that no longer exists in the store is already cleared (a double
    // click, or a teammate got there first): not a failure. An id that still
    // exists but is not offered in this category is refused.
    const failed = wanted.filter(id => !byId.has(id) && (fresh.existing.has(id) || !id.startsWith("planner/")));
    const picked = wanted.filter(id => byId.has(id)).map(id => byId.get(id));
    if (!picked.length) return { deleted: 0, freedBytes: 0, failed };

    // Posts stop pointing at the pictures first: if this step fails nothing is
    // deleted, and if a later delete fails the file is merely a leftover.
    if (category === "posted") {
      const pathnames = new Set(picked.flatMap(group => group.files.map(file => file.pathname)));
      await clearPostedPictures(pathnames, actor);
    }

    const batches = [];
    let current = [];
    let size = 0;
    for (const group of picked) {
      if (size + group.files.length > BATCH_SIZE && current.length) { batches.push(current); current = []; size = 0; }
      current.push(group);
      size += group.files.length;
    }
    if (current.length) batches.push(current);

    let deleted = 0;
    let freedBytes = 0;
    for (const batch of batches) {
      try {
        await deleteBlobs(batch.flatMap(group => group.files.map(file => file.url)));
        deleted += batch.reduce((sum, group) => sum + group.files.length, 0);
        freedBytes += batch.reduce((sum, group) => sum + group.bytes, 0);
      } catch {
        failed.push(...batch.map(group => group.id));
      }
    }
    if (deleted > 0) { cached = null; onChanged(); }
    return { deleted, freedBytes, failed };
  }

  return { scan, clean };
}
