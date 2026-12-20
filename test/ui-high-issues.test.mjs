import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const read = name => fs.readFileSync(new URL("../public/" + name, import.meta.url), "utf8");
const app = read("app.js"), html = read("index.html"), css = read("styles.css"), login = read("login.html");
const between = (text, start, end) => text.slice(text.indexOf(start), text.indexOf(end));

function pendingDeletes() {
  const source = between(app, "// --- deferred delete helpers", "// --- end deferred delete helpers");
  const timers = new Map(), committed = [];
  let next = 0;
  const api = new Function(source + "return createPendingDeletes;")()({
    delay: 7000,
    commit: post => committed.push(post.id),
    setTimer: fn => (timers.set(++next, fn), next),
    clearTimer: id => timers.delete(id)
  });
  return { api, committed, runTimers: () => [...timers].forEach(([id, fn]) => { timers.delete(id); fn(); }) };
}
const list = () => [{ id: "a" }, { id: "b" }, { id: "c" }];

test("a delete is only sent once the undo window closes", () => {
  const { api, committed, runTimers } = pendingDeletes();
  api.add({ id: "b" }, 1);
  assert.deepEqual(committed, []);
  runTimers();
  assert.deepEqual(committed, ["b"]);
});

test("undo cancels the delete and returns the post and its position", () => {
  const { api, committed, runTimers } = pendingDeletes();
  api.add({ id: "b" }, 1);
  assert.equal(api.undo("b").index, 1);
  runTimers();
  assert.deepEqual(committed, []);
  assert.equal(api.undo("b"), null);
});

test("a pending post stays hidden after a refresh but is kept in whole-planner saves", () => {
  const { api } = pendingDeletes();
  api.add({ id: "b" }, 1);
  assert.deepEqual(api.hide(list()).map(p => p.id), ["a", "c"]);
  assert.deepEqual(api.restore([{ id: "a" }, { id: "c" }]).map(p => p.id), ["a", "b", "c"]);
  assert.match(app, /posts: pendingDeletes\.restore\(posts\)/);
});

test("both delete buttons offer Undo instead of deleting at once", () => {
  assert.equal(app.match(/deleteWithUndo\(post\)/g)?.length, 3); // definition, tile, editor
  assert.equal(app.match(/method: "DELETE",[\s\S]{0,140}removed a post/g)?.length, 1);
  assert.match(html, /<div id="undoStack" class="undo-stack" role="status"/);
});

test("icon-only navigation keeps a name, and marks the current page", () => {
  for (const label of ["Tasks", "Grid Planner", "Calendar", "Library", "Settings"]) {
    assert.match(html, new RegExp(`aria-label="${label}" title="${label}"[^>]*class="nav`));
  }
  assert.match(app, /setAttribute\("aria-current", "page"\)/);
});

test("grid tiles and library cards can be opened from the keyboard", () => {
  assert.match(html, /<button class="tile-open" type="button"><\/button>/);
  assert.match(app, /class="library-card"[^>]*><button class="tile-open" type="button" aria-label=/);
  assert.match(css, /\.tile-open\{[^}]*pointer-events:none/);
  assert.match(css, /\.tile-open:focus-visible\{[^}]*outline:/);
});

test("overlays behave as dialogs: named, Escape closes, background inert, focus returns", () => {
  const source = between(app, "function setupModals()", "// --- end modal helpers");
  for (const needle of ['"dialog"', '"aria-modal"', '"Escape"', ".inert = ", "returnFocus"]) assert.ok(source.includes(needle), needle);
  const editor = between(app, "function setGridEditorOpen(open)", "function closeGridEditor()");
  for (const needle of ['"dialog"', ".inert = ", "editor-modal-open"]) assert.ok(editor.includes(needle), needle);
  assert.match(css, /body\.editor-modal-open\{overflow:hidden\}/);
});

function ratio(a, b) {
  const lum = hex => {
    const [r, g, bl] = hex.match(/\w\w/g).map(v => parseInt(v, 16) / 255).map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4);
    return .2126 * r + .7152 * g + .0722 * bl;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + .05) / (lo + .05);
}

test("button and muted text colours reach 4.5:1", () => {
  const token = name => [...css.matchAll(new RegExp(`--${name}:(#[0-9a-f]{6})`, "gi"))].at(-1)[1].slice(1);
  assert.ok(ratio("ffffff", token("brand2")) >= 4.5);
  for (const name of ["brand2", "muted", "green"]) assert.ok(ratio(token(name), token("bg")) >= 4.5, name);
  assert.doesNotMatch(css.slice(css.indexOf("/* Loren Bullard brand layer */") + 600), /#788ca5/i);
});

test("no text is set smaller than 11px", () => {
  const sizes = [...css.matchAll(/font(?:-size)?:[^;}]*?(?<![\d.])(\d+(?:\.\d+)?)px/g)].map(m => Number(m[1]));
  assert.deepEqual(sizes.filter(size => size > 0 && size < 11), []);
});

test("phone form fields are 16px so iPhone does not zoom on focus", () => {
  assert.match(css, /@media\(max-width:700px\)\{\s*input:not\(\[type=checkbox\]\):not\(\[type=radio\]\):not\(\[type=range\]\),select,textarea\{font-size:16px!important\}/);
  assert.match(login, /\.field input\{[^}]*font-size:16px/);
});
