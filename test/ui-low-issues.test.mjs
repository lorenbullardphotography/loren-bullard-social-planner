import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const read = name => fs.readFileSync(new URL("../public/" + name, import.meta.url), "utf8");
const app = read("app.js"), html = read("index.html"), css = read("styles.css"), login = read("login.html");

test("text characters are no longer used as icons", () => {
  for (const glyph of ["▱", "▧", "⌖", "⟳", "⋮⋮", "⌄", "↺", "▶"]) {
    assert.ok(!app.includes(glyph) && !html.includes(glyph), glyph);
  }
});

test("every icon that is used is drawn in the sprite", () => {
  const used = [...`${app}\n${html}`.matchAll(/href="#i-([a-z]+)/g)].map(match => match[1]);
  assert.ok(used.length >= 7);
  for (const name of [...used, "play", "stack"]) assert.match(html, new RegExp(`<symbol id="i-${name}" viewBox="0 0 24 24">`), name);
  assert.match(css, /\.ico\{[^}]*stroke:currentColor/);
});

test("tile badges have a dark backing so they read on light photos", () => {
  assert.match(css, /\.type-icon,\.location-icon,\.handle\{[^}]*background:rgba\(30,28,26,\.\d+\)/);
  assert.match(css, /\.type-icon:empty\{display:none\}/);
});

test("full-height layouts use the dynamic viewport, with vh as the fallback", () => {
  for (const [name, text] of [["styles.css", css], ["login.html", login]]) {
    const vh = [...text.matchAll(/([a-z-]+):((?:min\([^;{}]*?)?(?:calc\()?100vh[^;}]*)/g)];
    assert.ok(vh.length, name);
    for (const [, property, value] of vh) assert.ok(text.includes(`${property}:${value.replaceAll("100vh", "100dvh")}`), `${name} ${property}:${value}`);
  }
});

test("both pages draw to the screen edges and pad around the notch and home bar", () => {
  for (const page of [html, login]) assert.match(page, /content="width=device-width, initial-scale=1, viewport-fit=cover"/);
  for (const side of ["top", "right", "bottom", "left"]) assert.ok(css.includes(`safe-area-inset-${side}`), side);
  assert.match(login, /safe-area-inset-bottom/);
});

test("the phone editor says scroll, not swipe", () => {
  assert.doesNotMatch(app, /Swipe through fields/);
  assert.match(app, /Scroll for more fields/);
});

test("the location badge does not sit on top of the type badge", () => {
  assert.match(css, /\.type-icon:not\(:empty\)~\.location-icon\{right:35px\}/);
});

test("the icon sheet takes up no space on the page", () => {
  // The hidden attribute does nothing on SVG, which would leave a 300x150 gap.
  assert.match(html, /<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" class="icon-sheet" width="0" height="0" aria-hidden="true">/);
  assert.match(css, /\.icon-sheet\{position:absolute;overflow:hidden\}/);
});
