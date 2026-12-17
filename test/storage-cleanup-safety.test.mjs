import test from "node:test";
import assert from "node:assert/strict";
import { setupIsolatedDataDir } from "./fixtures/isolated-data-dir.mjs";

setupIsolatedDataDir();
process.env.BLOB_READ_WRITE_TOKEN = "";
const server = await import("../server.mjs");
const { writeStored, readStored } = await import("../lib/store.mjs");
const { createStorageCleanup } = await import("../lib/storage-cleanup-service.mjs");
const { createPlannerService } = await import("../lib/planner-service.mjs");

const HOST = "https://abc.public.blob.vercel-storage.com/";
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-17T12:00:00Z");
const blob = (pathname, daysOld = 30) => ({ pathname, size: 100, url: HOST + pathname, uploadedAt: new Date(NOW - daysOld * DAY).toISOString() });
const url = name => HOST + "planner/" + name;

// --- where deleting is allowed
test("cleanup is allowed only with a store token AND production (or an explicit opt-in)", () => {
  const allowed = server.storageCleanupAllowed;
  assert.equal(allowed({}), false);
  assert.equal(allowed({ VERCEL_ENV: "production" }), false, "no token");
  assert.equal(allowed({ BLOB_READ_WRITE_TOKEN: "t" }), false, "a laptop with the real token");
  assert.equal(allowed({ BLOB_READ_WRITE_TOKEN: "t", VERCEL_ENV: "preview" }), false);
  assert.equal(allowed({ BLOB_READ_WRITE_TOKEN: "t", VERCEL_ENV: "production" }), true);
  assert.equal(allowed({ BLOB_READ_WRITE_TOKEN: "t", STORAGE_CLEANUP_ENABLED: "true" }), true);
});

// --- service safety net
function svc(blobs, refs) {
  return createStorageCleanup({
    configured: () => true, now: () => NOW,
    listBlobs: async () => blobs,
    readReferences: async () => refs,
    deleteBlobs: async () => { throw new Error("must not delete"); },
    clearPostedPictures: async () => 0
  });
}
const empty = () => new Set();

test("a scan refuses to run when the planner reports no pictures in use at all", async () => {
  const service = svc([blob("planner/a.jpg"), blob("planner/b.jpg")], { liveRefs: empty(), postedRefs: empty(), heldRefs: empty() });
  await assert.rejects(() => service.scan({}), /Safety check/);
  await assert.rejects(() => service.clean({ category: "leftovers", ids: ["planner/a.jpg"] }), /Safety check/);
});

test("a scan refuses to run when most of a sizeable store looks unused", async () => {
  const blobs = Array.from({ length: 30 }, (_, i) => blob(`planner/f${i}.jpg`));
  const service = svc(blobs, { liveRefs: new Set(["planner/f0.jpg"]), postedRefs: empty(), heldRefs: empty() });
  await assert.rejects(() => service.scan({}), /Safety check/);
});

test("a normal store with some unused files still scans", async () => {
  const blobs = Array.from({ length: 30 }, (_, i) => blob(`planner/f${i}.jpg`));
  const live = new Set(blobs.slice(0, 20).map(item => item.pathname));
  const scan = await svc(blobs, { liveRefs: live, postedRefs: empty(), heldRefs: empty() }).scan({});
  assert.equal(scan.leftovers.fileCount, 10);
});

test("an id outside planner/ is refused, not silently ignored", async () => {
  const blobs = [blob("planner/a.jpg"), blob("other/x.jpg")];
  const service = svc(blobs, { liveRefs: new Set(["planner/a.jpg"]), postedRefs: empty(), heldRefs: empty() });
  const result = await service.clean({ category: "leftovers", ids: ["other/x.jpg"] });
  assert.deepEqual(result, { deleted: 0, freedBytes: 0, failed: ["other/x.jpg"] });
});

// --- what counts as in use (legacy document mode: no database in tests)
async function seedPlanner(posts, scratch = []) {
  await writeStored("planner-data", { version: 1, posts, scratch, team: [], activity: [], settings: {} });
}

test("legacy mode: published posts' pictures are 'posted', every other picture is in use", async () => {
  await seedPlanner(
    [
      { id: "p1", status: "posted", image: url("posted-main.jpg"), images: [url("posted-slide.jpg")], coverImage: url("posted-cover.jpg") },
      { id: "d1", status: "draft", image: url("draft.jpg"), images: [url("draft-slide.jpg")], coverImage: url("draft-cover.jpg") }
    ],
    [{ id: "i1", image: url("idea.jpg") }]
  );
  const refs = await server.readStorageReferences();
  for (const name of ["posted-main", "posted-slide", "posted-cover"]) assert.ok(refs.postedRefs.has(`planner/${name}.jpg`), name);
  for (const name of ["draft", "draft-slide", "draft-cover", "idea"]) assert.ok(refs.liveRefs.has(`planner/${name}.jpg`), name);
  assert.equal(refs.liveRefs.has("planner/posted-main.jpg"), false);
});

test("clearPostedPictures removes only the matching pictures from posted posts", async () => {
  await seedPlanner([
    { id: "p1", status: "posted", caption: "hello", image: url("a.jpg"), images: [url("a.jpg"), url("keep.jpg")], coverImage: url("a.jpg") },
    { id: "d1", status: "draft", image: url("a.jpg") }
  ]);
  const changed = await server.clearPostedPictures(new Set(["planner/a.jpg"]), { name: "Wife" });
  assert.equal(changed, 1);
  const saved = await readStored("planner-data", {});
  const posted = saved.posts.find(post => post.id === "p1");
  // The post normalizer makes the first remaining carousel picture the main image.
  assert.equal(posted.image, url("keep.jpg"));
  assert.deepEqual(posted.images, [url("keep.jpg")]);
  assert.equal(posted.coverImage, "");
  assert.equal(posted.caption, "hello");
  assert.equal(saved.posts.find(post => post.id === "d1").image, url("a.jpg"), "a draft is never touched");
  assert.match(saved.activity[0].text, /Wife removed stored pictures from 1 posted post/);
});

test("clearPostedPictures changes nothing when no posted post uses the files", async () => {
  await seedPlanner([{ id: "p1", status: "posted", image: url("z.jpg") }]);
  const before = await readStored("planner-data", {});
  assert.equal(await server.clearPostedPictures(new Set(["planner/other.jpg"]), { name: "x" }), 0);
  assert.equal((await readStored("planner-data", {})).version, before.version);
});

// --- Undo stops after the 30-day hold
function undoRepo(deletedAt) {
  const calls = { restored: 0, consumed: 0 };
  return {
    calls,
    repository: {
      withTransaction: fn => fn({}),
      getActivityForUpdate: async () => ({ undo_payload: { type: "restore-asset", id: "a1", data: {}, sortKey: 1, revision: 2 } }),
      getAssetForUpdateIncludingDeleted: async () => ({ deleted_at: deletedAt, revision: 2 }),
      recordChange: async () => 5,
      restoreAssetRow: async () => { calls.restored++; },
      recordActivity: async () => {},
      consumeActivityUndo: async () => { calls.consumed++; }
    }
  };
}

test("Undo of a delete works within 30 days", async () => {
  const { repository, calls } = undoRepo(new Date(Date.now() - 2 * DAY));
  const result = await createPlannerService({ repository }).undoActivity({ id: "x", actor: { name: "A" } });
  assert.equal(result.ok, true);
  assert.equal(calls.restored, 1);
});

test("Undo of a delete is stale after 31 days, so no broken pictures come back", async () => {
  const { repository, calls } = undoRepo(new Date(Date.now() - 31 * DAY));
  const result = await createPlannerService({ repository }).undoActivity({ id: "x", actor: { name: "A" } });
  assert.deepEqual(result, { error: "stale" });
  assert.equal(calls.restored, 0);
});
