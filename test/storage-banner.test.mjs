import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const source = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const from = "// --- storage banner state";
const to = "// --- end storage banner state";
assert.ok(source.includes(from) && source.includes(to), "app.js must mark the storage banner state block");
const context = vm.createContext({});
vm.runInContext(source.slice(source.indexOf(from), source.indexOf(to)), context);

const MB = 1024 * 1024;
const GB = 1024 * MB;
const usage = (usedMb, limitBytes = GB, configured = true) => ({ configured, usedBytes: usedMb * MB, limitBytes });

test("nothing shows below 70% of the space", () => {
  const state = context.storageBannerState({ configured: true, usedBytes: 699, limitBytes: 1000 }, null);
  assert.deepEqual({ ...state }, { level: null, text: "" });
  assert.equal(context.storageBannerState(usage(500), null).level, null);
});

test("a calm heads-up shows from 70% with the exact wording", () => {
  const state = context.storageBannerState(usage(720), null);
  assert.equal(state.level, "calm");
  assert.equal(state.text, "Heads up: 720 MB of 1 GB used.");
});

test("a firm warning shows from 90%", () => {
  const state = context.storageBannerState(usage(940), null);
  assert.equal(state.level, "firm");
  assert.equal(state.text, "Almost full: 940 MB of 1 GB used. Free up space so uploads keep working.");
});

test("exactly 70% and 90% sit on the higher level", () => {
  assert.equal(context.storageBannerState({ configured: true, usedBytes: 70, limitBytes: 100 }, null).level, "calm");
  assert.equal(context.storageBannerState({ configured: true, usedBytes: 90, limitBytes: 100 }, null).level, "firm");
  assert.equal(context.storageBannerState({ configured: true, usedBytes: 69, limitBytes: 100 }, null).level, null);
});

test("a dismissed calm banner stays hidden, but a firm one is not hidden by it", () => {
  assert.equal(context.storageBannerState(usage(720), "calm").level, null);
  assert.equal(context.storageBannerState(usage(940), "calm").level, "firm");
  assert.equal(context.storageBannerState(usage(940), "firm").level, null);
});

test("nothing shows when storage is not connected or usage is unavailable", () => {
  assert.equal(context.storageBannerState(usage(940, GB, false), null).level, null);
  assert.equal(context.storageBannerState(usage(940, 0), null).level, null);
  assert.equal(context.storageBannerState({ configured: true, usedBytes: 5 * GB }, null).level, null);
  assert.equal(context.storageBannerState(null, null).level, null);
  assert.equal(context.storageBannerState(undefined, null).level, null);
});

test("amounts read naturally: whole megabytes below 1 GB, trimmed gigabytes above", () => {
  const state = context.storageBannerState({ configured: true, usedBytes: 1.5 * GB * 0.95, limitBytes: 1.5 * GB }, null);
  assert.match(state.text, /1\.4 GB of 1\.5 GB/);
  const small = context.storageBannerState({ configured: true, usedBytes: 720 * MB, limitBytes: 950 * MB }, null);
  assert.equal(small.text, "Heads up: 720 MB of 950 MB used.");
});

test("banner wording uses plain terms, never Blob or orphan", () => {
  for (const mb of [720, 940]) {
    const { text } = context.storageBannerState(usage(mb), null);
    assert.doesNotMatch(text, /blob|orphan|vercel/i);
  }
});
