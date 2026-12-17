import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const source = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const block = (from, to) => {
  assert.ok(source.includes(from) && source.includes(to), `app.js must contain ${from} and ${to}`);
  return source.slice(source.indexOf(from), source.indexOf(to));
};
const context = vm.createContext({ esc: value => String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;") });
vm.runInContext(block("// --- storage banner state", "// --- end storage banner state"), context);
vm.runInContext(block("// --- storage cleanup helpers", "// --- end storage cleanup helpers"), context);

const MB = 1024 * 1024;
const group = (id, bytes = 2 * MB, previewUrl = "https://x.test/" + id) => ({ id, bytes, previewUrl, files: [{ pathname: id, size: bytes, url: previewUrl }], uploadedAt: "2026-10-01T00:00:00.000Z" });
const category = groups => ({ groups, fileCount: groups.length, bytes: groups.reduce((sum, item) => sum + item.bytes, 0) });

test("confirm text for leftovers is plain and permanent", () => {
  assert.equal(context.cleanupConfirmText("leftovers", 3, 6 * MB), "This permanently deletes 3 files (6 MB). This cannot be undone.");
});

test("confirm text uses the singular for one file", () => {
  assert.equal(context.cleanupConfirmText("leftovers", 1, 2 * MB), "This permanently deletes 1 file (2 MB). This cannot be undone.");
});

test("confirm text for already posted explains the posts keep their captions", () => {
  const text = context.cleanupConfirmText("posted", 2, 4 * MB);
  assert.equal(text, "This permanently deletes 2 files (4 MB). This cannot be undone. Their pictures will be removed from the posts that used them; captions and dates stay.");
});

test("group markup shows the heading, the total and one tick box per group", () => {
  const html = context.cleanupGroupMarkup("leftovers", category([group("planner/a.jpg"), group("planner/b.jpg", 4 * MB)]));
  assert.match(html, /Leftover files/);
  assert.match(html, /2 files, 6 MB/);
  assert.equal((html.match(/class="cleanup-pick"/g) || []).length, 2);
  assert.match(html, /data-group-id="planner\/a\.jpg"/);
  assert.match(html, /data-group-id="planner\/b\.jpg"/);
  assert.match(html, /Select all/);
});

test("already-posted markup uses its own heading", () => {
  const html = context.cleanupGroupMarkup("posted", category([group("planner/p.jpg")]));
  assert.match(html, /Already posted/);
  assert.match(html, /1 file, 2 MB/);
});

test("an empty category says there is nothing to clear and offers no button", () => {
  const html = context.cleanupGroupMarkup("leftovers", category([]));
  assert.match(html, /Nothing to clear here/);
  assert.doesNotMatch(html, /cleanup-run/);
});

test("ids are escaped in the markup", () => {
  const html = context.cleanupGroupMarkup("leftovers", category([group('planner/"><x.jpg')]));
  assert.doesNotMatch(html, /"><x/);
});

test("card text never says orphan or Blob", () => {
  for (const name of ["leftovers", "posted"]) {
    const html = context.cleanupGroupMarkup(name, category([group("planner/a.jpg")]));
    assert.doesNotMatch(html, /orphan|blob|vercel/i);
  }
  assert.doesNotMatch(context.cleanupConfirmText("posted", 1, MB), /orphan|blob|vercel/i);
});

test("the not-connected message is plain", () => {
  assert.match(context.cleanupNotConnectedText(), /storage isn.t connected/i);
});

test("selectedCleanupTotals sums the ticked groups", () => {
  const data = category([group("planner/a.jpg", 2 * MB), group("planner/b.jpg", 4 * MB), group("planner/c.jpg", MB)]);
  assert.deepEqual({ ...context.selectedCleanupTotals(data, ["planner/a.jpg", "planner/c.jpg"]) }, { fileCount: 2, bytes: 3 * MB });
  assert.deepEqual({ ...context.selectedCleanupTotals(data, []) }, { fileCount: 0, bytes: 0 });
});
