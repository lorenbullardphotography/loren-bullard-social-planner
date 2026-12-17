import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { EventEmitter } from "node:events";
import { setupIsolatedDataDir } from "./fixtures/isolated-data-dir.mjs";

setupIsolatedDataDir();
const { handleRequest, isSafeMediaMime, allowedUploadContentType } = await import("../server.mjs");

function call({ method = "GET", url = "/", cookie = "", body = null }) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = { host: "localhost:8787", ...(cookie ? { cookie } : {}) };
  const res = {
    statusCode: 200, headers: {}, body: "",
    writeHead(status, headers = {}) { this.statusCode = status; this.headers = { ...this.headers, ...headers }; },
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    end(chunk = "") { this.body += chunk; }
  };
  process.nextTick(() => {
    if (body !== null) req.emit("data", JSON.stringify(body));
    req.emit("end");
  });
  return handleRequest(req, res).then(() => ({ status: res.statusCode, json: res.body ? safeJson(res.body) : null }));
}
function safeJson(text) { try { return JSON.parse(text); } catch { return null; } }

async function signIn(login, password) {
  const req = new EventEmitter();
  req.method = "POST"; req.url = "/auth/login"; req.headers = { host: "localhost:8787" };
  const res = { statusCode: 200, headers: {}, body: "", writeHead(s, h = {}) { this.statusCode = s; this.headers = { ...this.headers, ...h }; }, setHeader(n, v) { this.headers[n.toLowerCase()] = v; }, end(c = "") { this.body += c; } };
  process.nextTick(() => { req.emit("data", JSON.stringify({ login, password })); req.emit("end"); });
  await handleRequest(req, res);
  assert.equal(res.statusCode, 200);
  return res.headers["set-cookie"].split(";")[0];
}

test("non-admin cannot manage team, reset admin passwords, or self-promote", async () => {
  const admin = await signIn("Loren", "admin");
  const created = await call({ method: "POST", url: "/api/team/members", cookie: admin, body: { name: "Intern Ian", role: "Assistant", password: "internpass1" } });
  assert.equal(created.status, 201);
  const ian = await signIn("Intern Ian", "internpass1");
  const members = (await call({ url: "/api/team/members", cookie: ian })).json.members;
  const loren = members.find(m => m.name === "Loren");

  assert.equal((await call({ method: "POST", url: "/api/team/members", cookie: ian, body: { name: "Evil", role: "Admin", password: "evilpass123" } })).status, 403);
  assert.equal((await call({ method: "PUT", url: `/api/team/members/${loren.id}`, cookie: ian, body: { name: "Loren", password: "hijacked123" } })).status, 403);
  assert.equal((await call({ method: "DELETE", url: `/api/team/members/${loren.id}`, cookie: ian })).status, 403);

  const promote = await call({ method: "PUT", url: "/api/auth/profile", cookie: ian, body: { name: "Intern Ian", role: "Admin" } });
  assert.equal(promote.status, 403);
  // Updating own name/password without touching the role still works.
  const rename = await call({ method: "PUT", url: "/api/auth/profile", cookie: ian, body: { name: "Intern Ian", role: "Assistant", password: "newinternpw1", currentPassword: "internpass1" } });
  assert.equal(rename.status, 200);
  assert.equal(rename.json.user.role, "Assistant");
  // Admin password is untouched.
  await signIn("Loren", "admin");
});

test("new team members default to a non-admin role", async () => {
  const admin = await signIn("Loren", "admin");
  const created = await call({ method: "POST", url: "/api/team/members", cookie: admin, body: { name: "No Role Nora", password: "norolepass1" } });
  assert.equal(created.status, 201);
  assert.notEqual(created.json.member.role, "Admin");
});

test("the last Admin cannot be demoted", async () => {
  const admin = await signIn("Loren", "admin");
  const members = (await call({ url: "/api/team/members", cookie: admin })).json.members;
  for (const m of members.filter(m => m.role === "Admin" && m.name !== "Loren")) {
    await call({ method: "DELETE", url: `/api/team/members/${m.id}`, cookie: admin });
  }
  const demote = await call({ method: "PUT", url: "/api/auth/profile", cookie: admin, body: { name: "Loren", role: "Editor" } });
  assert.equal(demote.status, 400);
});

test("SVG and other active-content media types are rejected", async () => {
  for (const mime of ["image/svg+xml", "IMAGE/SVG+XML", "image/xhtml+xml", "text/html", "application/json"]) {
    assert.equal(isSafeMediaMime(mime), false, mime);
    assert.equal(allowedUploadContentType(mime), null, mime);
  }
  for (const mime of ["image/jpeg", "image/png", "image/heic", "video/mp4", "video/quicktime"]) {
    assert.equal(isSafeMediaMime(mime), true, mime);
  }
  const admin = await signIn("Loren", "admin");
  const svg = `data:image/svg+xml;base64,${Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>").toString("base64")}`;
  const res = await call({ method: "POST", url: "/api/assets", cookie: admin, body: { data: svg } });
  assert.equal(res.status, 400);
});

async function rawCall({ method = "GET", url = "/", cookie = "", body = null }) {
  const req = new EventEmitter();
  req.method = method; req.url = url; req.headers = { host: "localhost:8787", ...(cookie ? { cookie } : {}) };
  const res = { statusCode: 200, headers: {}, body: "", writeHead(s, h = {}) { this.statusCode = s; this.headers = { ...this.headers, ...h }; }, setHeader(n, v) { this.headers[n.toLowerCase()] = v; }, end(c = "") { this.body += c; } };
  process.nextTick(() => { if (body !== null) req.emit("data", JSON.stringify(body)); req.emit("end"); });
  await handleRequest(req, res);
  return res;
}

test("password change revokes old sessions but keeps the current device signed in", async () => {
  const admin = await signIn("Loren", "admin");
  await call({ method: "POST", url: "/api/team/members", cookie: admin, body: { name: "Session Sam", role: "Editor", password: "sessionpw1" } });
  const stolen = await signIn("Session Sam", "sessionpw1");
  const device = await signIn("Session Sam", "sessionpw1");
  assert.equal((await call({ url: "/api/auth/me", cookie: stolen })).status, 200);

  const change = await rawCall({ method: "PUT", url: "/api/auth/profile", cookie: device, body: { name: "Session Sam", password: "sessionpw2", currentPassword: "sessionpw1" } });
  assert.equal(change.statusCode, 200);
  const fresh = change.headers["set-cookie"].split(";")[0];

  assert.equal((await call({ url: "/api/auth/me", cookie: stolen })).status, 401);
  assert.equal((await call({ url: "/api/auth/me", cookie: device })).status, 401);
  assert.equal((await call({ url: "/api/auth/me", cookie: fresh })).status, 200);
});

test("admin resetting a member's password signs that member out everywhere", async () => {
  const admin = await signIn("Loren", "admin");
  const created = await call({ method: "POST", url: "/api/team/members", cookie: admin, body: { name: "Reset Rita", role: "Editor", password: "ritapass1" } });
  const rita = await signIn("Reset Rita", "ritapass1");
  await call({ method: "PUT", url: `/api/team/members/${created.json.member.id}`, cookie: admin, body: { name: "Reset Rita", password: "ritapass2" } });
  assert.equal((await call({ url: "/api/auth/me", cookie: rita })).status, 401);
  assert.equal((await call({ url: "/api/auth/me", cookie: admin })).status, 200);
});

test("logout invalidates the cookie server-side", async () => {
  const admin = await signIn("Loren", "admin");
  await call({ method: "POST", url: "/api/team/members", cookie: admin, body: { name: "Logout Lee", role: "Editor", password: "leepass123" } });
  const lee = await signIn("Logout Lee", "leepass123");
  await call({ method: "POST", url: "/auth/logout", cookie: lee });
  assert.equal((await call({ url: "/api/auth/me", cookie: lee })).status, 401);
});

test("Instagram connect and disconnect are Admin-only", async () => {
  const admin = await signIn("Loren", "admin");
  await call({ method: "POST", url: "/api/team/members", cookie: admin, body: { name: "Insta Ivy", role: "Editor", password: "ivypass123" } });
  const ivy = await signIn("Insta Ivy", "ivypass123");
  assert.equal((await call({ method: "POST", url: "/api/instagram/disconnect", cookie: ivy })).status, 403);
  assert.equal((await call({ method: "POST", url: "/api/instagram/disconnect", cookie: admin })).status, 200);
  const start = await rawCall({ url: "/auth/instagram", cookie: ivy });
  assert.equal(start.statusCode, 302);
  assert.doesNotMatch(start.headers.Location, /instagram\.com\/oauth/);
});

test("Instagram OAuth state is bound to the user who started it", async () => {
  const admin = await signIn("Loren", "admin");
  const other = await call({ method: "POST", url: "/api/team/members", cookie: admin, body: { name: "Admin Two", role: "Admin", password: "admintwo123" } });
  assert.equal(other.status, 201);
  const second = await signIn("Admin Two", "admintwo123");
  // A forged/foreign state must never reach the token exchange.
  const callback = await rawCall({ url: "/auth/instagram/callback?code=abc&state=1.2.someone-else.deadbeef", cookie: second });
  assert.match(callback.headers.Location, /meta=error/);
  assert.match(callback.headers.Location, /state/i);
});

test("setting a new password requires the current password", async () => {
  const admin = await signIn("Loren", "admin");
  await call({ method: "POST", url: "/api/team/members", cookie: admin, body: { name: "Current Cass", role: "Editor", password: "cass-pass-1" } });
  const cass = await signIn("Current Cass", "cass-pass-1");
  const missing = await call({ method: "PUT", url: "/api/auth/profile", cookie: cass, body: { name: "Current Cass", password: "cass-pass-2" } });
  assert.equal(missing.status, 403);
  const wrong = await call({ method: "PUT", url: "/api/auth/profile", cookie: cass, body: { name: "Current Cass", password: "cass-pass-2", currentPassword: "nope" } });
  assert.equal(wrong.status, 403);
  // Still signed in, old password still works.
  assert.equal((await call({ url: "/api/auth/me", cookie: cass })).status, 200);
  const ok = await call({ method: "PUT", url: "/api/auth/profile", cookie: cass, body: { name: "Current Cass", password: "cass-pass-2", currentPassword: "cass-pass-1" } });
  assert.equal(ok.status, 200);
  await signIn("Current Cass", "cass-pass-2");
});

test("an Admin can't change their own password through the team route", async () => {
  const admin = await signIn("Loren", "admin");
  const me = (await call({ url: "/api/team/members", cookie: admin })).json.members.find(m => m.name === "Loren");
  const res = await call({ method: "PUT", url: `/api/team/members/${me.id}`, cookie: admin, body: { name: "Loren", password: "sneaky-new-pw" } });
  assert.equal(res.status, 400);
});

async function attempt(login, password) {
  const res = await rawCall({ method: "POST", url: "/auth/login", body: { login, password } });
  return res;
}

test("repeated wrong passwords lock the account, and an Admin reset unlocks it", async () => {
  const admin = await signIn("Loren", "admin");
  const created = await call({ method: "POST", url: "/api/team/members", cookie: admin, body: { name: "Lockout Lou", role: "Editor", password: "lou-pass-123" } });
  for (let i = 0; i < 5; i++) assert.equal((await attempt("Lockout Lou", "wrong-guess")).statusCode, 401);
  const locked = await attempt("Lockout Lou", "lou-pass-123");
  assert.equal(locked.statusCode, 429);
  assert.ok(Number(locked.headers["retry-after"]) > 0);
  // Admin password reset clears the lock.
  await call({ method: "PUT", url: `/api/team/members/${created.json.member.id}`, cookie: admin, body: { name: "Lockout Lou", password: "lou-pass-456" } });
  assert.equal((await attempt("Lockout Lou", "lou-pass-456")).statusCode, 200);
});

test("a successful sign-in resets the failure count; unknown names get the same 401", async () => {
  const admin = await signIn("Loren", "admin");
  await call({ method: "POST", url: "/api/team/members", cookie: admin, body: { name: "Reset Ray", role: "Editor", password: "ray-pass-123" } });
  for (let round = 0; round < 3; round++) {
    for (let i = 0; i < 4; i++) assert.equal((await attempt("Reset Ray", "bad")).statusCode, 401);
    assert.equal((await attempt("Reset Ray", "ray-pass-123")).statusCode, 200);
  }
  const unknown = await attempt("Nobody At All", "whatever1");
  assert.equal(unknown.statusCode, 401);
  assert.equal(JSON.parse(unknown.body).error, JSON.parse((await attempt("Reset Ray", "bad")).body).error);
});

test("post and idea ids are restricted to a safe character set", async () => {
  const { normalizePost, normalizeScratchEntry, safeId } = await import("../server.mjs");
  const evil = `"><img src=x onerror=alert(1)>`;
  assert.notEqual(normalizePost({ id: evil }).id, evil);
  assert.match(normalizePost({ id: evil }).id, /^[0-9a-f-]{36}$/);
  assert.notEqual(normalizeScratchEntry({ id: evil }).id, evil);
  for (const ok of ["a1", "post-1", "17895695668004550", "3f2b8c1e-aaaa-bbbb-cccc-123456789012", "asset-patch-test"]) {
    assert.equal(safeId(ok), ok);
  }
});

test("post links keep only http(s) URLs", async () => {
  const { normalizePost, safeLinkUrl } = await import("../server.mjs");
  assert.equal(normalizePost({ id: "a", permalink: "javascript:alert(1)" }).permalink, "");
  assert.equal(normalizePost({ id: "a", canvaUrl: "data:text/html,<script>alert(1)</script>" }).canvaUrl, "");
  assert.equal(normalizePost({ id: "a", permalink: "https://www.instagram.com/p/abc/" }).permalink, "https://www.instagram.com/p/abc/");
  assert.equal(safeLinkUrl("  https://www.canva.com/design/DAF/edit  "), "https://www.canva.com/design/DAF/edit");
  assert.equal(safeLinkUrl("not a url"), "");
  assert.equal(safeLinkUrl(""), "");
});

test("responses carry security headers, and vercel.json mirrors them", async () => {
  const { SECURITY_HEADERS } = await import("../lib/security-headers.mjs");
  const login = await rawCall({ url: "/login.html" });
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    assert.equal(login.headers[name.toLowerCase()] ?? login.headers[name], value, name);
  }
  const api = await rawCall({ url: "/api/auth/me" });
  assert.equal(api.statusCode, 401);
  assert.equal(api.headers[("X-Content-Type-Options").toLowerCase()] ?? api.headers["X-Content-Type-Options"], "nosniff");
  assert.match(SECURITY_HEADERS["Content-Security-Policy"], /frame-ancestors 'none'/);
  const vercel = JSON.parse(fs.readFileSync(new URL("../vercel.json", import.meta.url), "utf8"));
  const configured = Object.fromEntries(vercel.headers.find(entry => entry.source === "/(.*)").headers.map(h => [h.key, h.value]));
  assert.deepEqual(configured, SECURITY_HEADERS);
});

test("server faults return a generic 500 while bad input gets a specific 4xx", async () => {
  const admin = await signIn("Loren", "admin");
  // Malformed JSON is the caller's fault: say so.
  const req = new EventEmitter();
  req.method = "POST"; req.url = "/api/team/members"; req.headers = { host: "localhost:8787", cookie: admin };
  const res = { statusCode: 200, headers: {}, body: "", writeHead(s, h = {}) { this.statusCode = s; this.headers = { ...this.headers, ...h }; }, setHeader(n, v) { this.headers[n.toLowerCase()] = v; }, end(c = "") { this.body += c; } };
  process.nextTick(() => { req.emit("data", "{not json"); req.emit("end"); });
  await handleRequest(req, res);
  assert.equal(res.statusCode, 400);
  assert.match(res.body, /Invalid JSON/);

  // An internal fault (a request that makes a handler throw) must not leak its message.
  const broken = new EventEmitter();
  broken.method = "GET"; broken.url = "/api/auth/me"; broken.headers = { host: "localhost:8787", get cookie() { throw new Error("secret internal detail: /var/data/users.json"); } };
  const out = { statusCode: 200, headers: {}, body: "", writeHead(s, h = {}) { this.statusCode = s; }, setHeader() {}, end(c = "") { this.body += c; } };
  const originalError = console.error; console.error = () => {};
  try { await handleRequest(broken, out); } finally { console.error = originalError; }
  assert.equal(out.statusCode, 500);
  assert.doesNotMatch(out.body, /secret internal detail|users\.json/);
});

test("a mismatched confirmPassword is rejected everywhere a password is set", async () => {
  const admin = await signIn("Loren", "admin");
  const add = await call({ method: "POST", url: "/api/team/members", cookie: admin, body: { name: "Typo Tia", role: "Editor", password: "tia-pass-123", confirmPassword: "tia-pass-124" } });
  assert.equal(add.status, 400);
  const good = await call({ method: "POST", url: "/api/team/members", cookie: admin, body: { name: "Typo Tia", role: "Editor", password: "tia-pass-123", confirmPassword: "tia-pass-123" } });
  assert.equal(good.status, 201);
  const edit = await call({ method: "PUT", url: `/api/team/members/${good.json.member.id}`, cookie: admin, body: { name: "Typo Tia", password: "tia-pass-456", confirmPassword: "oops" } });
  assert.equal(edit.status, 400);
  const tia = await signIn("Typo Tia", "tia-pass-123");
  const self = await call({ method: "PUT", url: "/api/auth/profile", cookie: tia, body: { name: "Typo Tia", password: "tia-pass-789", currentPassword: "tia-pass-123", confirmPassword: "nope" } });
  assert.equal(self.status, 400);
  await signIn("Typo Tia", "tia-pass-123");
});
