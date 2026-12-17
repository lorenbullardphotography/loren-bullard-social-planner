import test from "node:test";
import assert from "node:assert/strict";
import { classifyStorage } from "../lib/storage-cleanup.mjs";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-17T12:00:00Z");
const HOST = "https://abc.public.blob.vercel-storage.com/";
const blob = (pathname, size = 100, daysOld = 30) => ({
  pathname, size, url: HOST + pathname, uploadedAt: new Date(NOW - daysOld * DAY).toISOString()
});
const run = (blobs, { live = [], posted = [], held = [], minAgeDays } = {}) => classifyStorage({
  blobs, liveRefs: new Set(live), postedRefs: new Set(posted), heldRefs: new Set(held), now: NOW, ...(minAgeDays ? { minAgeDays } : {})
});

test("a file in use by a live item is not offered", () => {
  const result = run([blob("planner/a.jpg"), blob("planner/thumbs/a.jpg", 10)], { live: ["planner/a.jpg"] });
  assert.equal(result.leftovers.fileCount, 0);
  assert.equal(result.posted.fileCount, 0);
});

test("an unused original and its thumbnail become one leftover group with summed size and the thumbnail as preview", () => {
  const result = run([blob("planner/a.jpg", 500), blob("planner/thumbs/a.jpg", 20)]);
  assert.equal(result.leftovers.groups.length, 1);
  const group = result.leftovers.groups[0];
  assert.equal(group.id, "planner/a.jpg");
  assert.deepEqual(group.files.map(file => file.pathname).sort(), ["planner/a.jpg", "planner/thumbs/a.jpg"]);
  assert.equal(group.bytes, 520);
  assert.equal(group.previewUrl, HOST + "planner/thumbs/a.jpg");
  assert.equal(result.leftovers.fileCount, 2);
  assert.equal(result.leftovers.bytes, 520);
});

test("a group with no thumbnail previews with the original", () => {
  const result = run([blob("planner/v.mov", 900)]);
  assert.equal(result.leftovers.groups[0].previewUrl, HOST + "planner/v.mov");
});

test("a thumbnail follows its original: kept when the original is in use", () => {
  const result = run([blob("planner/thumbs/a.jpg", 10)], { live: ["planner/a.png"] });
  assert.equal(result.leftovers.fileCount, 0);
});

test("a file used only by a published post, including its cover or carousel pictures, is offered as already posted", () => {
  const result = run(
    [blob("planner/cover.jpg", 300), blob("planner/thumbs/cover.jpg", 15), blob("planner/slide2.jpg", 200)],
    { posted: ["planner/cover.jpg", "planner/slide2.jpg"] }
  );
  assert.equal(result.leftovers.fileCount, 0);
  assert.equal(result.posted.groups.length, 2);
  assert.equal(result.posted.fileCount, 3);
  assert.equal(result.posted.bytes, 515);
});

test("a file in use by a live item and a published post is kept", () => {
  const result = run([blob("planner/a.jpg")], { live: ["planner/a.jpg"], posted: ["planner/a.jpg"] });
  assert.equal(result.leftovers.fileCount + result.posted.fileCount, 0);
});

test("a file held back because its item was deleted recently is kept", () => {
  const result = run([blob("planner/a.jpg")], { held: ["planner/a.jpg"] });
  assert.equal(result.leftovers.fileCount, 0);
  assert.equal(result.posted.fileCount, 0);
});

test("an unused file younger than the minimum age is counted as held back, not offered", () => {
  const result = run([blob("planner/new.jpg", 100, 3), blob("planner/old.jpg", 100, 30)]);
  assert.deepEqual(result.leftovers.groups.map(group => group.id), ["planner/old.jpg"]);
  assert.equal(result.heldBackCount, 1);
});

test("an unused file with a missing or invalid upload date is treated as too new", () => {
  const result = run([{ pathname: "planner/x.jpg", size: 1, url: HOST + "planner/x.jpg" }, { pathname: "planner/y.jpg", size: 1, url: HOST + "planner/y.jpg", uploadedAt: "nonsense" }]);
  assert.equal(result.leftovers.fileCount, 0);
  assert.equal(result.heldBackCount, 2);
});

test("a thumbnail with no original and no reference is its own leftover group", () => {
  const result = run([blob("planner/thumbs/z.jpg", 20)]);
  assert.deepEqual(result.leftovers.groups.map(group => group.id), ["planner/thumbs/z.jpg"]);
});

test("files outside planner/ are ignored", () => {
  const result = run([blob("other/x.jpg", 40)]);
  assert.equal(result.leftovers.fileCount, 0);
  assert.equal(result.posted.fileCount, 0);
  assert.equal(result.heldBackCount, 0);
});

test("a Date object upload time works the same as a string", () => {
  const result = run([{ pathname: "planner/d.jpg", size: 5, url: HOST + "planner/d.jpg", uploadedAt: new Date(NOW - 30 * DAY) }]);
  assert.equal(result.leftovers.fileCount, 1);
});

test("groups are listed largest first", () => {
  const result = run([blob("planner/small.jpg", 10), blob("planner/big.jpg", 900), blob("planner/mid.jpg", 100)]);
  assert.deepEqual(result.leftovers.groups.map(group => group.id), ["planner/big.jpg", "planner/mid.jpg", "planner/small.jpg"]);
});
