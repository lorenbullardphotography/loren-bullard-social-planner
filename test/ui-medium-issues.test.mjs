import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const read = name => fs.readFileSync(new URL("../public/" + name, import.meta.url), "utf8");
const app = read("app.js"), html = read("index.html"), css = read("styles.css");

function toasts() {
  const source = app.slice(app.indexOf("function notify("), app.indexOf("// --- end toast helpers"));
  const element = () => ({ textContent: "", hidden: true, classList: { add() { this.owner.hidden = true; }, remove() { this.owner.hidden = false; } } });
  const nodes = { "#toast": element(), "#errorToast": element(), "#errorToastText": element() };
  Object.values(nodes).forEach(node => { node.classList.owner = node; });
  const timers = [];
  const notify = new Function("$", "setTimeout", "clearTimeout", source + "return notify;")(
    selector => nodes[selector], fn => timers.push(fn), () => {});
  return { notify, nodes, runTimers: () => timers.splice(0).forEach(fn => fn()) };
}

test("errors stay until dismissed; ordinary messages clear themselves", () => {
  const { notify, nodes, runTimers } = toasts();
  notify("Upload failed", { error: true });
  notify("Saved");
  runTimers();
  assert.equal(nodes["#toast"].hidden, true);
  assert.equal(nodes["#toast"].textContent, "");
  assert.equal(nodes["#errorToast"].hidden, false);
  assert.equal(nodes["#errorToastText"].textContent, "Upload failed");
});

test("toasts are announced, errors assertively, and every failure path uses the error toast", () => {
  assert.match(html, /<div id="toast" class="toast hidden" role="status"/);
  assert.match(html, /<div id="errorToast" class="toast error-toast hidden"><span id="errorToastText" role="alert"><\/span><button id="errorToastDismiss" type="button">Dismiss<\/button>/);
  assert.match(css, /\.toast\.hidden\{display:block!important;opacity:0;pointer-events:none\}/);
  assert.equal(app.match(/notify\((error|err)\.message[^;\n]*\)/g).filter(call => !call.includes("error: true")).length, 0);
});

test("small controls get 44px hit areas, on touch too", () => {
  assert.match(css, /\.tile-delete::after\{content:"";position:absolute;inset:-9px\}/);
  assert.match(css, /\.preview-download-btn::after\{content:"";position:absolute;inset:-5px\}/);
  assert.match(css, /\.month-nav button\{min-width:44px;min-height:44px\}/);
  assert.match(css, /@media\(max-width:700px\),\(pointer:coarse\)\{[^@]*\.approval-pills button[^@]*min-height:44px/);
  assert.match(css, /@media\(max-width:700px\),\(pointer:coarse\)\{[^@]*\.mobile-editor-close::after/);
});

test("the phone editor is opaque", () => {
  assert.match(css, /#view-grid\.grid-editor-open \.inspector\{background:var\(--panel\)\}/);
});

test("no undefined --accent colour is used", () => {
  assert.doesNotMatch(css, /var\(--accent\)/);
});

test("reduced motion, reduced transparency and higher contrast are honoured", () => {
  for (const query of ["prefers-reduced-motion:reduce", "prefers-reduced-transparency:reduce", "prefers-contrast:more"]) {
    assert.ok(css.includes(`@media(${query})`), query);
  }
  assert.match(app, /function scrollBehavior\(\)[\s\S]{0,200}prefers-reduced-motion/);
  assert.doesNotMatch(app, /behavior: "smooth"/);
});

test("buttons respond to a press, and tiles are not all promoted to layers", () => {
  assert.match(css, /button:not\(\.tile-open\):active:not\(:disabled\)[^{]*\{scale:\.96\}/);
  assert.match(css, /\.tile\{transition:transform \.2s/);
  assert.doesNotMatch(css, /\.tile\{[^}]*will-change/);
  assert.doesNotMatch(css, /\.crop-rendered\{[^}]*will-change/);
});

test("comment delete shows on keyboard focus and on touch", () => {
  assert.match(css, /\.comment-delete-btn:focus-visible\{opacity:1\}/);
  assert.match(css, /@media\(hover:none\)\{[^@]*\.comment-delete-btn\{opacity:1/);
});
