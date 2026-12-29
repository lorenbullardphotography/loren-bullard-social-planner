import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { applyRowSnapshot } from "../server.mjs";

const app = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const server = fs.readFileSync(new URL("../server.mjs", import.meta.url), "utf8");
const between = (text, start, end) => text.slice(text.indexOf(start), text.indexOf(end));

test("row storage supplies planned posts and their order; synced posts come from the saved copy", () => {
  const planner = {
    version: 7,
    posts: [{ id: "old-b", status: "draft" }, { id: "old-a", status: "draft" }, { id: "ig", status: "posted" }],
    scratch: [],
    settings: { syncPhotoCount: 12 }
  };
  const snapshot = { posts: [{ id: "a", status: "draft", gridSortKey: "1024" }, { id: "b", status: "draft", gridSortKey: "2048" }], scratch: [], settings: { syncPhotoCount: 6 } };
  const merged = applyRowSnapshot(planner, snapshot);
  assert.deepEqual(merged.posts.map(post => post.id), ["a", "b", "ig"]);
  assert.deepEqual(merged.posts.slice(0, 2).map(post => post.gridSortKey), [1024, 2048]);
  assert.equal(merged.settings.syncPhotoCount, 6);
  assert.equal(merged.version, 7);
});

test("an Instagram sync replies with the same planner a page load does", () => {
  const sync = between(server, 'url.pathname === "/api/instagram/sync"', 'url.pathname.startsWith("/api/assets/") && req.method === "PATCH"');
  assert.match(sync, /planner: await withRowStorage\(saved\)/);
  const load = between(server, 'url.pathname === "/api/planner" && req.method === "GET"', 'url.pathname === "/api/planner/changes"');
  assert.match(load, /await withRowStorage\(planner\)/);
  assert.match(between(app, "async function syncInstagram(", "const PLANNER_POLL_DELTA_MS"), /await refreshActivityFeed\(\);/);
});

function canvaReturn(search) {
  const calls = { notes: [], views: [], url: null };
  const source = between(app, "function showCanvaResult(", "// --- end canva return");
  new Function("URLSearchParams", "history", "notify", "switchView", source + "return showCanvaResult;")(
    URLSearchParams,
    { replaceState: (state, title, url) => { calls.url = url; } },
    (message, options) => calls.notes.push([message, Boolean(options?.error)]),
    view => calls.views.push(view)
  )(search);
  return calls;
}

test("a failed Canva connection shows Canva's reason as an error", () => {
  const calls = canvaReturn("?canva=error&message=invalid_scope%3A%20not%20allowed");
  assert.deepEqual(calls.notes, [["Canva didn't connect: invalid_scope: not allowed", true]]);
  assert.deepEqual(calls.views, ["settings"]);
  assert.equal(calls.url, "/");
});

test("Canva success and missing setup are reported, and other visits are left alone", () => {
  assert.deepEqual(canvaReturn("?canva=connected").notes, [["Canva connected", false]]);
  assert.deepEqual(canvaReturn("?canva=not-configured").notes, [["Canva isn't set up on the planner yet.", true]]);
  assert.deepEqual(canvaReturn(""), { notes: [], views: [], url: null });
  assert.match(between(app, "async function init()", "init().catch"), /showCanvaResult\(location\.search\)/);
});

test("reels can be up to 100 MB while photos stay at 30 MB", () => {
  const source = between(app, "function assetSizeLimit(", "// --- end asset size limit");
  const limit = new Function(source + "return assetSizeLimit;")();
  assert.equal(limit({ type: "video/quicktime" }), 100 * 1024 * 1024);
  assert.equal(limit({ type: "video/mp4" }), 100 * 1024 * 1024);
  assert.equal(limit({ type: "image/jpeg" }), 30 * 1024 * 1024);
  assert.equal(app.match(/file\.size <?>?=? assetSizeLimit\(file\)/g)?.length, 3);
  assert.match(app, /Photos must be 30 MB or smaller and videos 100 MB or smaller/);
});
