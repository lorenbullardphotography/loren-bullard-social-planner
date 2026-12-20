import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

test("workflow automation settings occupy a full settings row", () => {
  const css = fs.readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
  assert.match(css, /\.automation-settings\{grid-column:1 \/ -1\}/);
});

test("content pillars, formats, and goals are separated into balanced cards", () => {
  const html = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const settingsSection = html.slice(html.indexOf('id="view-settings"'), html.indexOf('</section>\n  </main>'));
  assert.match(settingsSection, /<h4>Content pillars<\/h4>[\s\S]*?<textarea id="settingsPillars"/);
  assert.match(settingsSection, /<h4>Formats<\/h4>[\s\S]*?<textarea id="settingsFormats"/);
  assert.match(settingsSection, /<h4>Content goals<\/h4>[\s\S]*?<textarea id="settingsGoals"/);
  // Ensure formats and goals are in separate sections rather than one crammed section
  const formatCard = settingsSection.match(/<section class="settings-card">[\s\S]*?<h4>Formats<\/h4>[\s\S]*?<\/section>/)?.[0] || "";
  assert.doesNotMatch(formatCard, /id="settingsGoals"/);
});

test("account settings span 2 columns and automations use a responsive subgrid", () => {
  const css = fs.readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
  assert.match(css, /\.account-settings\{grid-column:span 2\}/);
  assert.match(css, /\.automation-list\{display:grid;grid-template-columns:repeat\(auto-fit,minmax\(280px,1fr\)\)/);
});


const readPublic = name => fs.readFileSync(new URL("../public/" + name, import.meta.url), "utf8");

test("smaller settings cards keep one height on tablet and desktop, not on phones", () => {
  const css = readPublic("styles.css");
  assert.match(css, /@media\(min-width:701px\)\{\s*\.settings-grid>\.settings-card:not\(\.automation-settings\):not\(\.team-settings\):not\(\.account-settings\)\{height:400px;overflow-y:auto\}/);
  assert.match(css, /\.settings-card>\*\{flex-shrink:0\}/);
});

test("the file cleanup list is the only scroll area in its card and keeps the delete button in view", () => {
  const css = readPublic("styles.css");
  assert.match(css, /#cleanupCard \.cleanup-body\{flex:1 1 0;min-height:0;overflow-y:auto/);
  assert.match(css, /\.cleanup-run\{position:sticky;bottom:0/);
  assert.doesNotMatch(css.match(/\.cleanup-grid\{[^}]*\}/)[0], /max-height|overflow/);
  assert.match(css, /@media\(max-width:700px\)\{\s*#cleanupCard \.cleanup-body\{flex:none;max-height:60vh\}/);
});

test("content system text boxes show ten lines and cannot be drag-resized", () => {
  const html = readPublic("index.html");
  for (const id of ["settingsPillars", "settingsFormats", "settingsGoals"]) {
    assert.match(html, new RegExp(`<textarea id="${id}" rows="10">`));
  }
  assert.match(readPublic("styles.css"), /\.settings-card textarea\{[^}]*resize:none/);
});

test("the team list holds its space while members load", () => {
  const app = readPublic("app.js");
  const source = app.slice(app.indexOf("function renderTeamSettings()"), app.indexOf("function openTeamMemberModal"));
  const render = (teamMembers, teamMembersLoaded) => {
    const host = { innerHTML: "", querySelectorAll: () => [] };
    new Function("$", "teamMembers", "teamMembersLoaded", source + "renderTeamSettings();")(() => host, teamMembers, teamMembersLoaded);
    return host.innerHTML;
  };
  const loading = render([], false);
  assert.equal(loading.match(/team-member-placeholder/g)?.length, 2);
  assert.doesNotMatch(loading, /No team members/);
  assert.match(render([], true), /No team members loaded/);
  assert.match(readPublic("styles.css"), /\.team-member-placeholder\{height:\d+px/);
});
