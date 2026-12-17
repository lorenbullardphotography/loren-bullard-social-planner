import test from "node:test";
import assert from "node:assert/strict";
import { createStorageCleanup } from "../lib/storage-cleanup-service.mjs";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-17T12:00:00Z");
const HOST = "https://abc.public.blob.vercel-storage.com/";
const blob = (pathname, size = 100, daysOld = 30) => ({ pathname, size, url: HOST + pathname, uploadedAt: new Date(NOW - daysOld * DAY).toISOString() });

function harness({ blobs = [], live = [], posted = [], held = [], configured = true, clock = { t: NOW } } = {}) {
  const state = { blobs: [...blobs], live: new Set(["planner/in-use-sentinel.jpg", ...live]), posted: new Set(posted), held: new Set(held) };
  const calls = { list: 0, deleted: [], cleared: [], changed: 0, order: [] };
  const deps = {
    configured: () => configured,
    now: () => clock.t,
    listBlobs: async () => { calls.list++; return [...state.blobs]; },
    readReferences: async () => ({ liveRefs: state.live, postedRefs: state.posted, heldRefs: state.held }),
    deleteBlobs: async urls => {
      if (state.failDelete) throw new Error("boom");
      calls.order.push("delete");
      calls.deleted.push(...urls);
      state.blobs = state.blobs.filter(item => !urls.includes(item.url));
    },
    clearPostedPictures: async (pathnames, actor) => {
      if (state.failClear) throw new Error("clear failed");
      calls.order.push("clear");
      calls.cleared.push({ pathnames: [...pathnames].sort(), actor });
      return pathnames.size;
    },
    onChanged: () => { calls.changed++; }
  };
  return { state, calls, clock, service: createStorageCleanup(deps) };
}

test("two scans inside the cache window list the store once; force lists again", async () => {
  const h = harness({ blobs: [blob("planner/a.jpg")] });
  await h.service.scan({});
  await h.service.scan({});
  assert.equal(h.calls.list, 1);
  await h.service.scan({ force: true });
  assert.equal(h.calls.list, 2);
});

test("a scan after the cache window lists again", async () => {
  const h = harness({ blobs: [blob("planner/a.jpg")] });
  await h.service.scan({});
  h.clock.t += 11 * 60 * 1000;
  await h.service.scan({});
  assert.equal(h.calls.list, 2);
});

test("not connected: nothing is listed and the answer says so", async () => {
  const h = harness({ configured: false, blobs: [blob("planner/a.jpg")] });
  const scan = await h.service.scan({});
  assert.equal(scan.configured, false);
  assert.equal(scan.leftovers.fileCount, 0);
  assert.equal(scan.posted.fileCount, 0);
  assert.equal(h.calls.list, 0);
  const result = await h.service.clean({ category: "leftovers", ids: ["planner/a.jpg"] });
  assert.deepEqual(result, { deleted: 0, freedBytes: 0, failed: ["planner/a.jpg"] });
  assert.equal(h.calls.deleted.length, 0);
});

test("scan reports leftovers, posted pictures, and files still too new", async () => {
  const h = harness({
    blobs: [blob("planner/old.jpg", 100), blob("planner/new.jpg", 100, 2), blob("planner/p.jpg", 50)],
    posted: ["planner/p.jpg"]
  });
  const scan = await h.service.scan({});
  assert.equal(scan.configured, true);
  assert.deepEqual(scan.leftovers.groups.map(group => group.id), ["planner/old.jpg"]);
  assert.deepEqual(scan.posted.groups.map(group => group.id), ["planner/p.jpg"]);
  assert.equal(scan.heldBackCount, 1);
  assert.ok(scan.scannedAt);
});

test("clean deletes the original and its thumbnail and reports files and bytes", async () => {
  const h = harness({ blobs: [blob("planner/a.jpg", 500), blob("planner/thumbs/a.jpg", 20)] });
  const result = await h.service.clean({ category: "leftovers", ids: ["planner/a.jpg"] });
  assert.deepEqual(result, { deleted: 2, freedBytes: 520, failed: [] });
  assert.deepEqual(h.calls.deleted.sort(), [HOST + "planner/a.jpg", HOST + "planner/thumbs/a.jpg"]);
  assert.equal(h.calls.changed, 1);
});

test("an id that became in use after the scan is refused and never deleted", async () => {
  const h = harness({ blobs: [blob("planner/a.jpg"), blob("planner/b.jpg")] });
  await h.service.scan({});
  h.state.live.add("planner/a.jpg");
  const result = await h.service.clean({ category: "leftovers", ids: ["planner/a.jpg", "planner/b.jpg"] });
  assert.deepEqual(result.failed, ["planner/a.jpg"]);
  assert.equal(result.deleted, 1);
  assert.deepEqual(h.calls.deleted, [HOST + "planner/b.jpg"]);
});

test("an id from the other category is refused", async () => {
  const h = harness({ blobs: [blob("planner/p.jpg")], posted: ["planner/p.jpg"] });
  const result = await h.service.clean({ category: "leftovers", ids: ["planner/p.jpg"] });
  assert.deepEqual(result.failed, ["planner/p.jpg"]);
  assert.equal(h.calls.deleted.length, 0);
});

test("a second identical clean finds the files already gone: 0 deleted, no error", async () => {
  const h = harness({ blobs: [blob("planner/a.jpg")] });
  await h.service.clean({ category: "leftovers", ids: ["planner/a.jpg"] });
  const again = await h.service.clean({ category: "leftovers", ids: ["planner/a.jpg"] });
  assert.equal(again.deleted, 0);
  assert.equal(again.freedBytes, 0);
  assert.deepEqual(again.failed, []);
});

test("clean always re-lists the store instead of trusting the cache", async () => {
  const h = harness({ blobs: [blob("planner/a.jpg")] });
  await h.service.scan({});
  await h.service.clean({ category: "leftovers", ids: ["planner/a.jpg"] });
  assert.equal(h.calls.list, 2);
});

test("deletes go out in batches of at most 100 urls", async () => {
  const blobs = Array.from({ length: 120 }, (_, i) => blob(`planner/f${i}.jpg`));
  const batches = [];
  const h = harness({ blobs });
  const original = h.service;
  const svc = createStorageCleanup({
    configured: () => true, now: () => NOW, onChanged() {},
    listBlobs: async () => blobs,
    readReferences: async () => ({ liveRefs: new Set(["planner/in-use-sentinel.jpg"]), postedRefs: new Set(), heldRefs: new Set() }), maxOfferedShare: 1.1,
    deleteBlobs: async urls => { batches.push(urls.length); },
    clearPostedPictures: async () => 0
  });
  const result = await svc.clean({ category: "leftovers", ids: blobs.map(item => item.pathname) });
  assert.equal(result.deleted, 120);
  assert.ok(batches.every(size => size <= 100));
  assert.equal(batches.reduce((sum, size) => sum + size, 0), 120);
  assert.ok(original);
});

test("a failing batch lists its ids as failed and the rest carry on", async () => {
  const blobs = Array.from({ length: 150 }, (_, i) => blob(`planner/f${i}.jpg`));
  let call = 0;
  const svc = createStorageCleanup({
    configured: () => true, now: () => NOW, onChanged() {},
    listBlobs: async () => blobs,
    readReferences: async () => ({ liveRefs: new Set(["planner/in-use-sentinel.jpg"]), postedRefs: new Set(), heldRefs: new Set() }), maxOfferedShare: 1.1,
    deleteBlobs: async () => { call++; if (call === 1) throw new Error("boom"); },
    clearPostedPictures: async () => 0
  });
  const result = await svc.clean({ category: "leftovers", ids: blobs.map(item => item.pathname) });
  assert.ok(result.failed.length > 0 && result.failed.length < 150);
  assert.equal(result.deleted + result.failed.length, 150);
});

test("posted: pictures are cleared from the posts before the files are deleted, thumbnails included", async () => {
  const h = harness({ blobs: [blob("planner/p.jpg", 300), blob("planner/thumbs/p.jpg", 10)], posted: ["planner/p.jpg"] });
  const result = await h.service.clean({ category: "posted", ids: ["planner/p.jpg"], actor: { name: "Wife" } });
  assert.equal(result.deleted, 2);
  assert.deepEqual(h.calls.cleared, [{ pathnames: ["planner/p.jpg", "planner/thumbs/p.jpg"], actor: { name: "Wife" } }]);
  assert.deepEqual(h.calls.order, ["clear", "delete"]);
});

test("posted: if clearing the posts fails nothing is deleted", async () => {
  const h = harness({ blobs: [blob("planner/p.jpg")], posted: ["planner/p.jpg"] });
  h.state.failClear = true;
  await assert.rejects(() => h.service.clean({ category: "posted", ids: ["planner/p.jpg"] }), /clear failed/);
  assert.equal(h.calls.deleted.length, 0);
});

test("leftovers never touch the posts", async () => {
  const h = harness({ blobs: [blob("planner/a.jpg")] });
  await h.service.clean({ category: "leftovers", ids: ["planner/a.jpg"] });
  assert.equal(h.calls.cleared.length, 0);
});

test("an unknown category or non-array ids throws", async () => {
  const h = harness();
  await assert.rejects(() => h.service.clean({ category: "bogus", ids: [] }), /Unknown category/);
  await assert.rejects(() => h.service.clean({ category: "leftovers", ids: "x" }), /ids/);
});
