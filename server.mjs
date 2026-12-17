import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { createUsageCache } from "./lib/blob-usage-cache.mjs";
import { thumbUrlFor } from "./lib/thumbnail-urls.mjs";
import { extractBlobPathnames } from "./lib/storage-cleanup.mjs";
import { createStorageCleanup, listAllBlobs } from "./lib/storage-cleanup-service.mjs";
import { dataDir, deleteStored, getDatabaseClient, hasDirectDatabase, readStored, readStoredField, readStoredIds, storageMode, writeStored, writeStoredField } from "./lib/store.mjs";
import { applyWorkflowAutomations, normalizeWorkflowAutomations } from "./lib/workflow-automations.mjs";
import { createPlannerRepository } from "./lib/planner-repository.mjs";
import { createPlannerService } from "./lib/planner-service.mjs";
import { handleUpload } from "@vercel/blob/client";
import { SECURITY_HEADERS, HSTS } from "./lib/security-headers.mjs";
import { backupConfig, createR2Client, listBackups, runBackup } from "./lib/backup.mjs";

// Row storage is additive and opt-in, activated in two separate stages —
// with both unset (the default), every route below behaves exactly as it
// did before Task 2, using the legacy whole-document planner_store path.
//
// Stage 1, PLANNER_ROW_STORAGE_ENABLED: turns on row READS (the change feed)
// for preview verification. Stage 2, PLANNER_ROW_WRITES_ENABLED: turns on
// row WRITES (every create/patch/delete/reorder/undo endpoint) once that
// read-side preview has been accepted. Neither flag does anything by
// itself, though: both require a completed migration whose parity report
// came back clean (checked at runtime via hasVerifiedMigrationParity(),
// not just trusted from the env var) — see getPlannerReadService() below.
const PLANNER_ROW_STORAGE_ENABLED = String(process.env.PLANNER_ROW_STORAGE_ENABLED || "").toLowerCase() === "true";
const PLANNER_ROW_WRITES_ENABLED = String(process.env.PLANNER_ROW_WRITES_ENABLED || "").toLowerCase() === "true";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, "public");
// Uploads live under DATA_DIR (the persistent disk in production, e.g.
// Render's /var/data — see render.yaml and lib/store.mjs), not under the
// app's own code directory: publicDir gets replaced wholesale on every
// deploy, so anything written there is gone on the next release.
const uploadsDir = path.join(dataDir, "uploads");
const legacyUploadsDir = path.join(publicDir, "uploads");

// One-time migration for files saved under the old, deploy-ephemeral
// location before this fix: move them under DATA_DIR so existing asset
// links don't 404. Safe to run on every boot — skips once the old
// directory is empty/gone, and never overwrites a same-named file.
function migrateLegacyUploads() {
  try {
    if (!fs.existsSync(legacyUploadsDir)) return;
    const entries = fs.readdirSync(legacyUploadsDir);
    if (!entries.length) return;
    fs.mkdirSync(uploadsDir, { recursive: true });
    for (const entry of entries) {
      const from = path.join(legacyUploadsDir, entry);
      const to = path.join(uploadsDir, entry);
      if (fs.statSync(from).isDirectory() || fs.existsSync(to)) continue;
      fs.renameSync(from, to);
    }
  } catch (error) {
    console.error("Legacy uploads migration failed:", error.message);
  }
}
migrateLegacyUploads();

function loadDotEnv() {
  const envPath = path.join(__dirname, ".env");
  if (!fs.existsSync(envPath)) return;
  for (const raw of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const i = line.indexOf("=");
    if (i < 0) continue;
    const key = line.slice(0, i).trim();
    let value = line.slice(i + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = value;
  }
}
loadDotEnv();

const PORT = Number(process.env.PORT || 8787);
const APP_ID = process.env.INSTAGRAM_APP_ID || "";
const APP_SECRET = process.env.INSTAGRAM_APP_SECRET || "";
const REDIRECT_URI = process.env.INSTAGRAM_REDIRECT_URI || `http://localhost:${PORT}/auth/instagram/callback`;
const CANVA_CLIENT_ID = process.env.CANVA_CLIENT_ID || "";
const CANVA_CLIENT_SECRET = process.env.CANVA_CLIENT_SECRET || "";
const CANVA_REDIRECT_URI = process.env.CANVA_REDIRECT_URI || `http://localhost:${PORT}/auth/canva/callback`;
const API_VERSION = process.env.META_API_VERSION || "v25.0";
const PLANNER_PASSWORD = process.env.PLANNER_PASSWORD || "";
const IS_PRODUCTION = process.env.NODE_ENV === "production" || Boolean(process.env.VERCEL) || Boolean(process.env.RENDER);
// Session cookies are signed with this secret, so a guessable value lets anyone
// forge a login. Production must supply a real one; only local development may
// fall back to a throwaway default (never the shared password).
if (IS_PRODUCTION && String(process.env.AUTH_SECRET || "").length < 32) {
  throw new Error("AUTH_SECRET must be set to a random value of at least 32 characters in production (e.g. `openssl rand -hex 32`).");
}
const AUTH_SECRET = process.env.AUTH_SECRET || "planner-development-secret";
// Default assumes Vercel Blob's Hobby (free) plan, whose real cap is 1GB —
// kept a little under that so this app's own check trips before Vercel's
// does. Set ASSET_STORAGE_LIMIT_MB explicitly if the account is on a
// different plan.
const ASSET_STORAGE_LIMIT_MB = Math.max(50, Number(process.env.ASSET_STORAGE_LIMIT_MB) || 950);
const ACCOUNT_SESSION_DAYS = 14;
const ROLLBACK_HISTORY_LIMIT = 40;

const ROLE_VALUES = ["Admin", "Photographer", "Social Media Manager", "Assistant", "Editor"];
let plannerMutationQueue = Promise.resolve();
const DEFAULT_ACCOUNTS = [
  { name: "Loren", role: "Admin" },
  { name: "Brooke", role: "Admin" }
];
function publicUser(user) {
  return user ? { id: user.id, name: user.name, role: user.role } : null;
}
async function readUsers() {
  const users = await readStored("planner-users", []);
  return Array.isArray(users) ? users : [];
}
async function writeUsers(users) {
  return writeStored("planner-users", users);
}
// The first-run password comes from INITIAL_ADMIN_PASSWORD. Outside production
// it falls back to "admin" so local development and tests keep working; in
// production an unset value yields a random password that is printed once.
function initialAdminPassword() {
  const configured = String(process.env.INITIAL_ADMIN_PASSWORD || "");
  if (configured.length >= 8) return configured;
  if (!IS_PRODUCTION) return "admin";
  const generated = crypto.randomBytes(12).toString("base64url");
  console.warn(`First-run admin accounts were created with a generated password: ${generated} — sign in and change it now (set INITIAL_ADMIN_PASSWORD to choose your own).`);
  return generated;
}
async function seedDefaultUsers() {
  const password = initialAdminPassword();
  const users = DEFAULT_ACCOUNTS.map(account => ({
    id: crypto.randomUUID(),
    name: account.name,
    role: account.role,
    passwordHash: hashPassword(password),
    createdAt: new Date().toISOString()
  }));
  await writeUsers(users);
  return users;
}
function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  return `scrypt$${salt}$${crypto.scryptSync(String(password), salt, 64).toString("hex")}`;
}
function passwordMatches(password, stored) {
  const [scheme, salt, digest] = String(stored || "").split("$");
  if (scheme !== "scrypt" || !salt || !digest) return false;
  const candidate = crypto.scryptSync(String(password || ""), salt, 64).toString("hex");
  const a = Buffer.from(candidate), b = Buffer.from(digest);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
// The signed cookie carries the user's sessionVersion; bumping it (password or
// role change, logout) invalidates every cookie issued before that point.
function sessionVersionOf(user) {
  return String(Number(user?.sessionVersion) || 0);
}
function revokeSessions(user) {
  user.sessionVersion = (Number(user.sessionVersion) || 0) + 1;
}
// Brute-force protection: five wrong passwords lock that account for 15
// minutes. State lives on the user record so it holds across serverless
// instances. Unknown names still pay for a hash so timing can't reveal which
// names exist.
const LOGIN_MAX_FAILURES = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const DUMMY_PASSWORD_HASH = hashPassword("not-a-real-password");
function loginLockRemainingMs(user) {
  const until = Number(user?.loginLockedUntil) || 0;
  return Math.max(0, until - Date.now());
}
function recordLoginFailure(user) {
  const now = Date.now();
  const windowStart = Number(user.loginWindowStart) || 0;
  if (!windowStart || now - windowStart > LOGIN_WINDOW_MS) {
    user.loginWindowStart = now;
    user.loginFailures = 0;
  }
  user.loginFailures = (Number(user.loginFailures) || 0) + 1;
  if (user.loginFailures >= LOGIN_MAX_FAILURES) {
    user.loginLockedUntil = now + LOGIN_WINDOW_MS;
    user.loginFailures = 0;
    user.loginWindowStart = 0;
  }
}
function clearLoginFailures(user) {
  delete user.loginFailures;
  delete user.loginWindowStart;
  delete user.loginLockedUntil;
}
// Clients send confirmPassword alongside a new password; if it is present it
// must match, so a typo can never become someone's password.
function passwordConfirmationMismatch(body) {
  return body.confirmPassword !== undefined && String(body.confirmPassword) !== String(body.password || "");
}
function createAccountSession(user) {
  const issued = String(Date.now());
  const payload = `${user.id}.${issued}.${sessionVersionOf(user)}`;
  const signature = crypto.createHmac("sha256", AUTH_SECRET).update(payload).digest("hex");
  return `${payload}.${signature}`;
}
function userFromSession(req, users) {
  const value = readCookies(req).planner_session || "";
  const parts = value.split(".");
  if (parts.length !== 4) return null;
  const [userId, issued, version, signature] = parts;
  if (!userId || !issued || !version || !signature || Date.now() - Number(issued) > 1000 * 60 * 60 * 24 * ACCOUNT_SESSION_DAYS) return null;
  const payload = `${userId}.${issued}.${version}`;
  const expected = crypto.createHmac("sha256", AUTH_SECRET).update(payload).digest("hex");
  const a = Buffer.from(signature), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  const user = users.find(item => item.id === userId);
  return user && sessionVersionOf(user) === version ? user : null;
}
function setAccountCookie(res, user) {
  const secure = IS_PRODUCTION ? "; Secure" : "";
  res.setHeader("Set-Cookie", `planner_session=${encodeURIComponent(createAccountSession(user))}; HttpOnly; SameSite=Lax; Path=/${secure}; Max-Age=${ACCOUNT_SESSION_DAYS * 86400}`);
}
function clearAccountCookie(res) {
  res.setHeader("Set-Cookie", "planner_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0");
}

function readJsonFile(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch { return fallback; }
}

let environmentSessionSeeded = false;
async function readSession() {
  await seedEnvironmentSession();
  return readStored("instagram-session", {});
}
async function writeSession(value) {
  return writeStored("instagram-session", value);
}
async function readCanvaSession(userId) { return readStored(`canva-session-${userId}`, {}); }
async function writeCanvaSession(userId, value) { return writeStored(`canva-session-${userId}`, value); }
async function seedEnvironmentSession() {
  if (environmentSessionSeeded || !process.env.INSTAGRAM_ACCESS_TOKEN) return;
  const existing = await readStored("instagram-session", {});
  if (!existing.access_token && !existing.disabled) {
    await writeSession({
      access_token: process.env.INSTAGRAM_ACCESS_TOKEN,
      source: "environment",
      stored_at: new Date().toISOString()
    });
  }
  environmentSessionSeeded = true;
}

function sendJson(res, status, data) {
  res.writeHead(status, {"Content-Type":"application/json; charset=utf-8", "Cache-Control":"no-store"});
  res.end(JSON.stringify(data));
}
function redirect(res, location) {
  res.writeHead(302, { Location: location });
  res.end();
}
// Errors carrying a status are safe to show to the caller; anything else is a
// server fault whose details stay in the logs.
function clientError(status, message) {
  return Object.assign(new Error(message), { status, clientSafe: true });
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", chunk => {
      raw += chunk;
      if (raw.length > 45 * 1024 * 1024) {
        reject(clientError(413, "Request body is too large."));
        req.destroy();
      }
    });
    req.on("end", () => {
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); }
      catch { reject(clientError(400, "Invalid JSON body.")); }
    });
    req.on("error", reject);
  });
}
function readCookies(req) {
  return Object.fromEntries((req.headers.cookie || "").split(";").map(part => part.trim()).filter(Boolean).map(part => {
    const i = part.indexOf("=");
    return [i < 0 ? part : part.slice(0, i), i < 0 ? "" : decodeURIComponent(part.slice(i + 1))];
  }));
}
function isAuthenticated(req) {
  if (!PLANNER_PASSWORD) return true;
  const value = readCookies(req).planner_auth || "";
  const [issued, signature] = value.split(".");
  if (!issued || !signature || Date.now() - Number(issued) > 1000 * 60 * 60 * 24 * 14) return false;
  const expected = crypto.createHmac("sha256", AUTH_SECRET).update(issued).digest("hex");
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function setAuthCookie(res, token) {
  const issued = String(Date.now());
  const signature = crypto.createHmac("sha256", AUTH_SECRET).update(issued).digest("hex");
  const secure = IS_PRODUCTION ? "; Secure" : "";
  res.setHeader("Set-Cookie", `planner_auth=${encodeURIComponent(`${issued}.${signature}`)}; HttpOnly; SameSite=Lax; Path=/${secure}; Max-Age=1209600`);
}
function clearAuthCookie(res) {
  res.setHeader("Set-Cookie", "planner_auth=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0");
}
function passwordsMatch(candidate) {
  const a = Buffer.from(String(candidate || ""));
  const b = Buffer.from(PLANNER_PASSWORD);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function createOAuthState(userId) {
  const payload = `${Date.now()}.${crypto.randomBytes(24).toString("hex")}.${userId}`;
  const signature = crypto.createHmac("sha256", AUTH_SECRET).update(payload).digest("hex");
  return `${payload}.${signature}`;
}
async function createCanvaOAuthState(userId) {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const nonce = crypto.randomBytes(24).toString("base64url");
  const payload = `${Date.now()}.${nonce}`;
  const signature = crypto.createHmac("sha256", AUTH_SECRET).update(payload).digest("hex");
  await writeStored(`canva-oauth-state-${nonce}`, { userId, verifier, createdAt: Date.now() });
  return { state: `${payload}.${signature}`, challenge };
}
async function parseCanvaOAuthState(state) {
  const [issued, nonce, signature] = String(state || "").split(".");
  if (!issued || !nonce || !signature || Date.now() - Number(issued) > 1000 * 60 * 10) return null;
  const payload = `${issued}.${nonce}`;
  const expected = crypto.createHmac("sha256", AUTH_SECRET).update(payload).digest("hex");
  const a = Buffer.from(signature), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  const record = await readStored(`canva-oauth-state-${nonce}`, null);
  await deleteStored(`canva-oauth-state-${nonce}`);
  return record && Date.now() - Number(record.createdAt || 0) <= 1000 * 60 * 10 ? record : null;
}
// The state is signed together with the user who started the flow, so a link
// minted by one account can't be completed in another account's session.
function isValidOAuthState(state, userId) {
  const [issued, nonce, stateUser, signature] = String(state || "").split(".");
  if (!issued || !nonce || !stateUser || !signature || !userId || stateUser !== userId || Date.now() - Number(issued) > 1000 * 60 * 10) return false;
  const payload = `${issued}.${nonce}.${stateUser}`;
  const expected = crypto.createHmac("sha256", AUTH_SECRET).update(payload).digest("hex");
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function canvaDesignId(value) {
  const match = String(value || "").match(/\/(?:design|api\/design)\/([^/?#]+)/);
  return match ? decodeURIComponent(match[1]) : "";
}
export async function waitForCanvaExport(job, token, { maxAttempts = 60, intervalMs = 1000 } = {}) {
  const jobId = job?.job?.id || job?.id;
  let result = job?.job || job;
  if (!jobId) throw new Error("Canva did not return an export job ID.");

  for (let attempt = 0; attempt < maxAttempts && result?.status !== "success"; attempt++) {
    await new Promise(resolve => setTimeout(resolve, intervalMs));
    const response = await fetchJson(`https://api.canva.com/rest/v1/exports/${jobId}`, { headers: { Authorization: `Bearer ${token}` } });
    result = response?.job || response;
  }
  return result;
}
async function canvaExportFormats(designId, token) {
  return fetchJson(`https://api.canva.com/rest/v1/designs/${encodeURIComponent(designId)}/export-formats`, {
    headers: { Authorization: `Bearer ${token}` }
  });
}
export function canvaContentType({ pageCount, designTypes = [], doctypeName = "", formats = {} }) {
  if (Number(pageCount) > 1) return "carousel";
  const isVideo = designTypes.some(type => /video|reel|movie/i.test(String(type))) || /\bvideo\b/i.test(doctypeName);
  return isVideo && formats?.mp4 ? "video" : "image";
}
export async function preferredCanvaExportType(designId, token) {
  const formats = await canvaExportFormats(designId, token);
  return formats?.formats?.mp4 ? "mp4" : "jpg";
}
export function canvaExportUrls(result) {
  const urls = result?.urls || result?.result?.urls || [];
  return Array.isArray(urls) ? urls.filter(Boolean) : [];
}
async function saveCanvaExport(url, formatType) {
  if (!url) throw new Error(`Canva did not return a ${formatType} export yet.`);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Canva ${formatType} download failed (${response.status})`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const contentType = formatType === "mp4" ? "video/mp4" : "image/jpeg";
  const filename = `${crypto.randomUUID()}.${formatType}`;
  const blob = await blobClient();
  if (blob) {
    let saved;
    try {
      saved = await blob.put(`planner/${filename}`, bytes, { access: "public", contentType, addRandomSuffix: false });
    } catch (error) {
      throw new Error(`Vercel Blob isn't responding right now (${error.message}). Check that the Blob store still exists and BLOB_READ_WRITE_TOKEN is still valid — a plan downgrade can revoke both.`);
    }
    recordBlobUsageDelta(bytes.length);
    return saved.url;
  }
  fs.mkdirSync(uploadsDir, { recursive: true });
  fs.writeFileSync(path.join(uploadsDir, filename), bytes);
  return `/uploads/${filename}`;
}
async function exportCanvaFiles(designId, token, formatType) {
  const job = await fetchJson("https://api.canva.com/rest/v1/exports", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ design_id: designId, format: { type: formatType, ...(formatType === "jpg" ? { quality: 90 } : {}), ...(formatType === "mp4" ? { quality: "vertical_1080p" } : {}) } })
  });
  const result = await waitForCanvaExport(job, token);
  const urls = canvaExportUrls(result);
  if (!urls.length) throw new Error(`Canva did not return a ${formatType} export yet.`);
  return Promise.all(urls.map(url => saveCanvaExport(url, formatType)));
}
async function exportCanvaFile(designId, token, formatType) {
  return (await exportCanvaFiles(designId, token, formatType))[0];
}
async function exportCanvaPreview(designId, token) {
  return (await exportCanvaFiles(designId, token, "jpg"))[0];
}
async function canvaTokenRequest(form) {
  const auth = Buffer.from(`${CANVA_CLIENT_ID}:${CANVA_CLIENT_SECRET}`).toString("base64");
  return fetchJson("https://api.canva.com/rest/v1/oauth/token", {
    method: "POST",
    headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: form
  });
}
async function canvaAccessToken(userId) {
  const session = await readCanvaSession(userId);
  if (!session.access_token) return null;
  if (session.expires_in && session.token_received_at && Date.now() < Number(session.token_received_at) + Number(session.expires_in) * 1000 - 60_000) return session.access_token;
  if (!session.refresh_token) return session.access_token;
  const form = new URLSearchParams({ grant_type: "refresh_token", refresh_token: session.refresh_token });
  const refreshed = await canvaTokenRequest(form);
  await writeCanvaSession(userId, { ...session, ...refreshed, token_received_at: Date.now(), refreshed_at: new Date().toISOString() });
  return refreshed.access_token;
}
function contentType(file) {
  const ext = path.extname(file).toLowerCase();
  return ({
    ".html":"text/html; charset=utf-8",
    ".css":"text/css; charset=utf-8",
    ".js":"text/javascript; charset=utf-8",
    ".svg":"image/svg+xml",
    ".png":"image/png",
    ".jpg":"image/jpeg",
    ".jpeg":"image/jpeg",
    ".webp":"image/webp",
    ".ico":"image/x-icon"
    ,".mp4":"video/mp4"
    ,".mov":"video/quicktime"
    ,".webm":"video/webm"
  })[ext] || "application/octet-stream";
}
export async function fetchJson(url, options={}) {
  const response = await fetch(url, options);
  const text = await response.text();
  let data;
  try { data = JSON.parse(text); } catch { data = {raw:text}; }
  if (!response.ok || data?.error) {
    const service = String(url).includes("api.canva.com") ? "Canva" : "Instagram";
    const message = data?.error?.message || data?.message || data?.error_description || `${service} request failed (${response.status})`;
    const err = new Error(message);
    err.details = data;
    throw err;
  }
  return data;
}
async function getInstagramProfile(token) {
  const fields = "user_id,username,account_type,media_count";
  const url = new URL(`https://graph.instagram.com/${API_VERSION}/me`);
  url.searchParams.set("fields", fields);
  url.searchParams.set("access_token", token);
  return fetchJson(url);
}
async function getInstagramMedia(token, limit = null) {
  const all = [];
  let url = new URL(`https://graph.instagram.com/${API_VERSION}/me/media`);
  url.searchParams.set("fields", "id,caption,media_type,media_url,thumbnail_url,permalink,timestamp");
  url.searchParams.set("limit", "100");
  url.searchParams.set("access_token", token);

  for (let page = 0; page < 50 && url; page++) {
    const result = await fetchJson(url);
    all.push(...(result.data || []));
    const next = result.paging?.next;
    url = next ? new URL(next) : null;
  }
  if (limit !== null && limit !== undefined) {
    return all.slice(0, Math.min(100, Math.max(3, Number(limit) || 12)));
  }
  return all;
}
async function exchangeCodeForToken(code) {
  const body = new URLSearchParams({
    client_id: APP_ID,
    client_secret: APP_SECRET,
    grant_type: "authorization_code",
    redirect_uri: REDIRECT_URI,
    code
  });
  const short = await fetchJson("https://api.instagram.com/oauth/access_token", {
    method: "POST",
    headers: {"Content-Type":"application/x-www-form-urlencoded"},
    body
  });

  const longUrl = new URL("https://graph.instagram.com/access_token");
  longUrl.searchParams.set("grant_type", "ig_exchange_token");
  longUrl.searchParams.set("client_secret", APP_SECRET);
  longUrl.searchParams.set("access_token", short.access_token);
  const long = await fetchJson(longUrl);

  return {
    access_token: long.access_token || short.access_token,
    user_id: short.user_id || null,
    expires_in: long.expires_in || null,
    stored_at: new Date().toISOString(),
    source: "oauth"
  };
}
async function refreshLongLivedToken(session) {
  const url = new URL("https://graph.instagram.com/refresh_access_token");
  url.searchParams.set("grant_type", "ig_refresh_token");
  url.searchParams.set("access_token", session.access_token);
  const refreshed = await fetchJson(url);
  const next = {
    ...session,
    access_token: refreshed.access_token || session.access_token,
    expires_in: refreshed.expires_in || session.expires_in,
    stored_at: new Date().toISOString(),
    source: "refreshed"
  };
  await writeSession(next);
  return next;
}
async function blobClient() {
  if (!process.env.BLOB_READ_WRITE_TOKEN) return null;
  return import("@vercel/blob");
}
// Total usage is persisted (planner_store key "blob-usage") and shared across
// serverless instances: list() is an advanced Blob operation (2,000/month on
// Hobby), so it runs at most once per 10 minutes instead of on every request.
// Uploads/deletes we perform ourselves adjust the stored total in place.
const BLOB_USAGE_KEY = "blob-usage";
const blobUsageTracker = createUsageCache({
  load: () => readStored(BLOB_USAGE_KEY, null),
  save: snapshot => writeStored(BLOB_USAGE_KEY, snapshot),
  list: async () => {
    const client = await blobClient();
    let cursor;
    let usedBytes = 0;
    do {
      const page = await client.list({ prefix: "planner/", ...(cursor ? { cursor } : {}) });
      usedBytes += (page.blobs || []).reduce((total, blob) => total + Number(blob.size || 0), 0);
      cursor = page.hasMore ? page.cursor : null;
    } while (cursor);
    return usedBytes;
  }
});
async function blobUsage() {
  const limitBytes = ASSET_STORAGE_LIMIT_MB * 1024 * 1024;
  if (!(await blobClient())) return { configured: false, usedBytes: 0, limitBytes };
  const snapshot = await blobUsageTracker.get();
  return { configured: true, usedBytes: snapshot.usedBytes, limitBytes, fetchedAt: snapshot.fetchedAt };
}
function recordBlobUsageDelta(bytes) {
  blobUsageTracker.nudge(bytes).catch(() => {});
}
export function isPlannerUploadPathname(pathname) {
  return typeof pathname === "string" && pathname.startsWith("planner/");
}
// Active-content types (SVG and other XML/HTML flavours) can run script when
// opened directly from our origin, so only plain raster images and video pass.
export function isSafeMediaMime(mime) {
  const value = String(mime || "").toLowerCase();
  if (!value.startsWith("image/") && !value.startsWith("video/")) return false;
  return !/svg|xml|html|script/.test(value);
}
export function allowedUploadContentType(clientPayload) {
  const mime = String(clientPayload || "").toLowerCase();
  return isSafeMediaMime(mime) ? mime : null;
}
// Uploaded files have unique UUID keys and are never overwritten, so browsers
// and the CDN may cache them for a year instead of Blob's one-month default.
export const UPLOAD_CACHE_MAX_AGE_SECONDS = 31536000;
// Browsers send {"type","size"} so the server can count an upload the moment
// its token is issued (a direct browser upload never passes through us);
// a bare mime string is still accepted.
export function parseUploadPayload(clientPayload) {
  const raw = String(clientPayload || "");
  if (raw.trimStart().startsWith("{")) {
    try {
      const parsed = JSON.parse(raw);
      const size = Number(parsed.size);
      return { mime: String(parsed.type || "").toLowerCase(), size: Number.isFinite(size) && size > 0 ? Math.floor(size) : 0 };
    } catch {}
  }
  return { mime: raw.toLowerCase(), size: 0 };
}
export function uploadTokenOptions(pathname, clientPayload, usage) {
  if (!isPlannerUploadPathname(pathname)) throw new Error("Invalid upload path.");
  const mime = allowedUploadContentType(parseUploadPayload(clientPayload).mime);
  if (!mime) throw new Error("Only images and reels are supported.");
  return {
    allowedContentTypes: [mime],
    addRandomSuffix: false,
    cacheControlMaxAge: UPLOAD_CACHE_MAX_AGE_SECONDS,
    maximumSizeInBytes: remainingUploadBytes(usage)
  };
}
export function remainingUploadBytes(usage) {
  return Math.max(0, Number(usage?.limitBytes || 0) - Number(usage?.usedBytes || 0));
}
async function deleteBlobUrl(url) {
  if (!url || !url.includes(".blob.vercel-storage.com")) return;
  try {
    const client = await blobClient();
    // The thumbnail uploaded beside the asset goes with it (best effort: old
    // assets have none, and deleting a missing blob is not an error).
    const thumb = thumbUrlFor(url);
    if (client) await client.del(thumb && thumb !== url ? [url, thumb] : url);
    // The deleted size isn't known cheaply, so recount at the next read
    // rather than let the stored total drift.
    blobUsageTracker.invalidate();
  } catch (error) {
    console.error("Blob cleanup failed:", error.message);
  }
}

// Every Vercel Blob URL a post uses: main image, carousel images and reel cover.
export function postBlobUrls(post) {
  const candidates = [post?.image, ...(Array.isArray(post?.images) ? post.images : []), post?.coverImage];
  const urls = candidates.filter(value => typeof value === "string" && value.includes(".blob.vercel-storage.com"));
  return [...new Set(urls)];
}

// What the storage cleanup screen needs to know is "in use". Live = every
// active asset/idea/setting/team record (all statuses, to be safe); posted =
// published posts held in the legacy document; held = items deleted in the
// last 30 days, which Undo can still bring back.
const CLEANUP_UNDO_GRACE_DAYS = 30;
export async function readStorageReferences() {
  const planner = await readPlanner();
  const postedPosts = planner.posts.filter(post => post.status === "posted");
  const plannerService = await getPlannerReadService();
  // A database is configured but row storage is not active here: this
  // environment would compare against stale legacy data and think every
  // newer picture is unused. Fail closed.
  if (hasDirectDatabase() && !plannerService) throw new Error("Safety check: the planner's row storage is not active in this environment.");
  let livePosts = planner.posts.filter(post => post.status !== "posted");
  let scratch = planner.scratch;
  let settings = planner.settings;
  let heldRefs = new Set();
  if (plannerService) {
    const repository = await getPlannerRepository();
    livePosts = await repository.listActiveAssets();
    scratch = await repository.listActiveIdeas();
    settings = await repository.getSettings();
    heldRefs = extractBlobPathnames(await repository.listRecentlyDeleted({ days: CLEANUP_UNDO_GRACE_DAYS }));
  }
  return {
    liveRefs: extractBlobPathnames({ livePosts, scratch, settings, team: planner.team }),
    postedRefs: extractBlobPathnames(postedPosts),
    heldRefs
  };
}

// Published posts keep their caption, date and details; only the stored
// pictures are removed from them.
export async function clearPostedPictures(pathnames, actor) {
  return withPlannerMutation(() => clearPostedPicturesNow(pathnames, actor));
}
async function clearPostedPicturesNow(pathnames, actor) {
  const planner = await readPlanner();
  const matches = url => [...extractBlobPathnames(url)].some(pathname => pathnames.has(pathname));
  let changed = 0;
  planner.posts = planner.posts.map(post => {
    if (post.status !== "posted" || !postBlobUrls(post).some(matches)) return post;
    changed++;
    return {
      ...post,
      image: matches(post.image || "") ? "" : post.image,
      images: (post.images || []).filter(url => !matches(url)),
      coverImage: matches(post.coverImage || "") ? "" : post.coverImage
    };
  });
  if (!changed) return 0;
  addActivity(planner, `${actor?.name || "Someone"} removed stored pictures from ${changed} posted ${changed === 1 ? "post" : "posts"}`);
  await writePlanner(planner);
  return changed;
}

// Deleting is irreversible, so only the real production deployment may do it
// (a laptop or preview that shares the store token cannot see production's
// data). STORAGE_CLEANUP_ENABLED=true opts another environment in on purpose.
export function storageCleanupAllowed(env = process.env) {
  if (!env.BLOB_READ_WRITE_TOKEN) return false;
  return env.VERCEL_ENV === "production" || env.STORAGE_CLEANUP_ENABLED === "true";
}

const storageCleanup = createStorageCleanup({
  configured: storageCleanupAllowed,
  listBlobs: async () => listAllBlobs(await blobClient()),
  deleteBlobs: async urls => { await (await blobClient()).del(urls); },
  readReferences: readStorageReferences,
  clearPostedPictures,
  onChanged: () => blobUsageTracker.invalidate()
});

export function instagramConnectionError(error) {
  const requiresReconnect = Number(error?.details?.error?.code) === 190;
  return {
    connected: !requiresReconnect,
    requiresReconnect,
    error: requiresReconnect
      ? "Your Instagram connection has expired. Reconnect Instagram to restore live photos."
      : error.message
  };
}

function publicInstagramStatus(session, extra = {}) {
  return {
    connected: Boolean(session?.access_token),
    configured: Boolean(APP_ID && APP_SECRET),
    shared: true,
    connected_at: session?.stored_at || null,
    last_synced_at: session?.last_synced_at || null,
    ...extra
  };
}

function normalizeComment(comment) {
  return {
    author: String(comment?.author || "Team").slice(0, 80),
    role: String(comment?.role || "").slice(0, 40),
    text: String(comment?.text || "").slice(0, 4000),
    at: comment?.at || new Date().toISOString()
  };
}

export const ASSET_EDITABLE_FIELDS = new Set([
  "type", "workflow", "status", "approval", "assignee", "priority", "pillar",
  "date", "scheduleState", "caption", "notes", "audio", "hashtags", "tagNotes",
  "altText", "location", "locationTag", "cropZoom", "cropX", "cropY",
  "comments", "coverImage", "image", "images", "assetKind", "canvaAssetType", "canvaPreviewUpdatedAt"
]);

function sanitizeFieldMap(map, sanitizeVal) {
  if (!map || typeof map !== "object" || Array.isArray(map)) return {};
  const out = {};
  for (const field of ASSET_EDITABLE_FIELDS) {
    if (Object.hasOwn(map, field)) {
      const cleaned = sanitizeVal(map[field]);
      if (cleaned !== undefined) out[field] = cleaned;
    }
  }
  return out;
}

// IDs end up in HTML attributes and URL paths on the client, so only accept a
// conservative character set; anything else is replaced with a fresh UUID.
export function safeId(value) {
  const id = String(value ?? "");
  return /^[A-Za-z0-9._:-]{1,120}$/.test(id) ? id : crypto.randomUUID();
}
// Links the UI renders as clickable hrefs must be plain http(s); this drops
// javascript:, data: and other schemes.
export function safeLinkUrl(value, max = 2000) {
  const text = String(value || "").trim().slice(0, max);
  if (!text) return "";
  try {
    const parsed = new URL(text);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? text : "";
  } catch { return ""; }
}

export function normalizePost(post) {
  const workflowValues = ["idea", "drafting", "needs-assets", "needs-caption", "needs-review", "feedback", "approved", "ready-meta", "meta-scheduled", "published", "archived"];
  const workflow = workflowValues.includes(post?.workflow)
    ? post.workflow
    : post?.status === "posted"
      ? "published"
      : post?.approval === "needs-review"
        ? "needs-review"
        : post?.approval === "feedback"
          ? "feedback"
        : post?.approval === "approved"
          ? "approved"
          : post?.status === "draft" ? "drafting" : "idea";
  const images = Array.isArray(post?.images) ? post.images.map(image => String(image || "").slice(0, 2000)).filter(Boolean).slice(0, 100) : [];
  const image = post?.metaId ? `/api/instagram/image/${encodeURIComponent(String(post.metaId))}` : String(post?.image || images[0] || "").slice(0, 2000);
  const revision = Math.max(1, Number(post?.revision) || 1);
  const fieldUpdatedRevision = sanitizeFieldMap(post?.fieldUpdatedRevision, v => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  });
  const fieldUpdatedAt = sanitizeFieldMap(post?.fieldUpdatedAt, v => (v ? String(v) : undefined));
  const fieldUpdatedBy = sanitizeFieldMap(post?.fieldUpdatedBy, v => (v ? String(v).slice(0, 80) : undefined));

  return {
    id: safeId(post?.id || crypto.randomUUID()),
    metaId: post?.metaId ? String(post.metaId) : "",
    image,
    images: post?.metaId ? [image] : images.length ? images : (image ? [image] : []),
    coverImage: String(post?.coverImage || ""),
    canvaUrl: safeLinkUrl(post?.canvaUrl),
    canvaDesignId: String(post?.canvaDesignId || "").slice(0, 200),
    canvaDesignTypes: Array.isArray(post?.canvaDesignTypes) ? post.canvaDesignTypes.map(type => String(type).slice(0, 40)).slice(0, 8) : [],
    canvaDoctypeName: String(post?.canvaDoctypeName || "").slice(0, 120),
    canvaAssetType: post?.canvaAssetType === "video" ? "video" : post?.canvaAssetType === "image" ? "image" : "",
    canvaPageCount: Math.max(0, Math.min(500, Number(post?.canvaPageCount) || 0)),
    canvaPreviewUpdatedAt: String(post?.canvaPreviewUpdatedAt || ""),
    assetKind: post?.assetKind === "video" ? "video" : "image",
    cropRatio: ["1:1", "4:5", "1.91:1", "9:16"].includes(post?.cropRatio) ? post.cropRatio : "4:5",
    cropZoom: Math.min(3, Math.max(1, Number(post?.cropZoom) || 1)),
    cropX: post?.cropX == null ? 50 : (Number.isFinite(Number(post.cropX)) ? Math.min(100, Math.max(0, Number(post.cropX))) : 50),
    cropY: post?.cropY == null ? 50 : (Number.isFinite(Number(post.cropY)) ? Math.min(100, Math.max(0, Number(post.cropY))) : 50),
    status: post?.status === "posted" ? "posted" : (post?.status === "draft" ? "draft" : "planned"),
    approval: ["needs-review", "feedback", "approved"].includes(post?.approval) ? post.approval : "feedback",
    type: String(post?.type || "IMAGE").trim().toUpperCase().slice(0, 30) || "IMAGE",
    date: String(post?.date || ""),
    time: String(post?.time || ""),
    scheduleState: ["draft", "ready", "scheduled"].includes(post?.scheduleState) ? post.scheduleState : "draft",
    workflow,
    assignee: String(post?.assignee || "").slice(0, 80),
    dueDate: String(post?.dueDate || "").slice(0, 10),
    priority: ["low", "normal", "high"].includes(post?.priority) ? post.priority : "normal",
    pillar: String(post?.pillar || "").slice(0, 80),
    goal: String(post?.goal || "").slice(0, 300),
    audience: String(post?.audience || "").slice(0, 300),
    hook: String(post?.hook || "").slice(0, 500),
    cta: String(post?.cta || "").slice(0, 300),
    hashtags: String(post?.hashtags || "").slice(0, 1000),
    audio: String(post?.audio || "").slice(0, 300),
    altText: String(post?.altText || "").slice(0, 500),
    location: String(post?.location || "").slice(0, 120),
    tags: Array.isArray(post?.tags) ? [...new Set(post.tags.map(tag => String(tag).trim().replace(/^#/, "")).filter(Boolean))].slice(0, 20) : [],
    locationTag: post?.locationTag && typeof post.locationTag === "object" ? {
      name: String(post.locationTag.name || "").slice(0, 120),
      latitude: Number.isFinite(Number(post.locationTag.latitude)) ? Math.max(-90, Math.min(90, Number(post.locationTag.latitude))) : null,
      longitude: Number.isFinite(Number(post.locationTag.longitude)) ? Math.max(-180, Math.min(180, Number(post.locationTag.longitude))) : null,
      source: ["metadata", "manual"].includes(post.locationTag.source) ? post.locationTag.source : "manual"
    } : null,
    client: String(post?.client || "").slice(0, 120),
    tagNotes: String(post?.tagNotes || "").slice(0, 500),
    checklist: Array.isArray(post?.checklist) ? post.checklist.slice(0, 20).map(item => ({
      label: String(item?.label || "").slice(0, 120),
      done: Boolean(item?.done)
    })).filter(item => item.label) : [],
    caption: String(post?.caption || ""),
    notes: String(post?.notes || ""),
    comments: Array.isArray(post?.comments) ? post.comments.map(normalizeComment) : [],
    timestamp: String(post?.timestamp || ""),
    permalink: safeLinkUrl(post?.permalink),
    revision,
    fieldUpdatedRevision,
    fieldUpdatedAt,
    fieldUpdatedBy,
    updatedBy: String(post?.updatedBy || ""),
    updatedAt: post?.updatedAt || new Date().toISOString()
  };
}

export function normalizeAssetChanges(changes = {}) {
  const candidate = normalizePost({ id: "candidate", image: "/placeholder.jpg", ...changes });
  return Object.fromEntries([...ASSET_EDITABLE_FIELDS]
    .filter(field => Object.hasOwn(changes, field))
    .map(field => [field, candidate[field]]));
}

export function applyAssetChanges(post, changes = {}, actor = {}, now = new Date().toISOString()) {
  const normalizedChanges = normalizeAssetChanges(changes);
  const normalizedPost = normalizePost(post);
  const changedFields = Object.keys(normalizedChanges);
  if (!changedFields.length) return normalizedPost;

  const nextRevision = normalizedPost.revision + 1;
  const nextFieldUpdatedRevision = { ...normalizedPost.fieldUpdatedRevision };
  const nextFieldUpdatedAt = { ...normalizedPost.fieldUpdatedAt };
  const nextFieldUpdatedBy = { ...normalizedPost.fieldUpdatedBy };
  const actorName = String(actor?.name || "").slice(0, 80);

  for (const field of changedFields) {
    nextFieldUpdatedRevision[field] = nextRevision;
    nextFieldUpdatedAt[field] = now;
    if (actorName) {
      nextFieldUpdatedBy[field] = actorName;
    } else {
      delete nextFieldUpdatedBy[field];
    }
  }

  if (Object.hasOwn(normalizedChanges, "comments")) {
    const commentKeys = new Set(normalizedPost.comments.map(comment => JSON.stringify(comment)));
    normalizedChanges.comments = [...normalizedPost.comments, ...normalizedChanges.comments.filter(comment => {
      const key = JSON.stringify(comment);
      if (commentKeys.has(key)) return false;
      commentKeys.add(key);
      return true;
    })];
  }

  return normalizePost({
    ...normalizedPost,
    ...normalizedChanges,
    revision: nextRevision,
    fieldUpdatedRevision: nextFieldUpdatedRevision,
    fieldUpdatedAt: nextFieldUpdatedAt,
    fieldUpdatedBy: nextFieldUpdatedBy,
    updatedBy: actorName || normalizedPost.updatedBy,
    updatedAt: now
  });
}

export function assetConflicts(post, submittedRevision, changes = {}) {
  const normalizedChanges = normalizeAssetChanges(changes);
  const normalizedPost = normalizePost(post);
  const subRev = Number(submittedRevision) || 1;
  const conflicts = {};

  for (const field of Object.keys(normalizedChanges)) {
    if (field === "comments") continue;
    const fieldRev = normalizedPost.fieldUpdatedRevision[field] || 1;
    if (fieldRev > subRev) {
      conflicts[field] = {
        currentValue: normalizedPost[field],
        updatedBy: normalizedPost.fieldUpdatedBy[field] || normalizedPost.updatedBy || "",
        updatedAt: normalizedPost.fieldUpdatedAt[field] || normalizedPost.updatedAt || ""
      };
    }
  }

  return conflicts;
}
export function normalizeScratchEntry(entry) {
  const status = entry?.status === "archived" ? "archived" : "active";
  const rawImage = String(entry?.image || "").slice(0, 2000);
  const images = Array.isArray(entry?.images)
    ? entry.images.map(img => String(img).trim().slice(0, 2000)).filter(Boolean).slice(0, 20)
    : (rawImage ? [rawImage] : []);
  const primaryImage = images[0] || rawImage;
  return {
    id: safeId(entry?.id || crypto.randomUUID()),
    title: String(entry?.title || "").slice(0, 160),
    body: String(entry?.body || "").slice(0, 6000),
    image: primaryImage,
    images: images.length ? images : (primaryImage ? [primaryImage] : []),
    format: String(entry?.format || "").slice(0, 40),
    pillar: String(entry?.pillar || "").slice(0, 80),
    goal: String(entry?.goal || "").slice(0, 240),
    hook: String(entry?.hook || "").slice(0, 300),
    cta: String(entry?.cta || "").slice(0, 240),
    tags: Array.isArray(entry?.tags) ? [...new Set(entry.tags.map(tag => String(tag).trim().replace(/^#/, "")).filter(Boolean))].slice(0, 20) : [],
    comments: Array.isArray(entry?.comments) ? entry.comments.map(normalizeComment) : [],
    status,
    createdBy: String(entry?.createdBy || "").slice(0, 80),
    updatedBy: String(entry?.updatedBy || "").slice(0, 80),
    createdAt: String(entry?.createdAt || new Date().toISOString()),
    updatedAt: String(entry?.updatedAt || new Date().toISOString())
  };
}

function defaultPlanner() {
  return { version: 0, posts: [], scratch: [], team: [], activity: [], settings: defaultSettings(), updatedAt: null };
}
function defaultSettings() {
  return {
    pillars: ["Newborn education", "Family sessions", "Motherhood", "Behind the scenes", "Client stories", "Photographer education", "Personal connection", "Offers and availability"],
    formats: ["IMAGE", "REEL", "CAROUSEL"],
    goals: ["Educate", "Connect", "Showcase work", "Book sessions", "Build trust"],
    syncPhotoCount: 12,
    workflowAutomations: normalizeWorkflowAutomations()
  };
}
export function normalizeSettings(settings) {
  const base = defaultSettings();
  return {
    pillars: Array.isArray(settings?.pillars) && settings.pillars.length ? settings.pillars.map(item => String(item).trim()).filter(Boolean).slice(0, 40) : base.pillars,
    formats: Array.isArray(settings?.formats) && settings.formats.length ? settings.formats.map(item => String(item).trim().toUpperCase()).filter(Boolean).slice(0, 20) : base.formats,
    goals: Array.isArray(settings?.goals) && settings.goals.length ? settings.goals.map(item => String(item).trim()).filter(Boolean).slice(0, 30) : base.goals,
    syncPhotoCount: Math.min(100, Math.max(3, Number(settings?.syncPhotoCount) || base.syncPhotoCount)),
    workflowAutomations: normalizeWorkflowAutomations(settings?.workflowAutomations)
  };
}

function normalizeActivityText(text) {
  return String(text || "")
    .replace(/a\s+Scratch\s+Book\s+idea/gi, "an idea")
    .replace(/Scratch\s+Book\s+idea/gi, "idea")
    .replace(/saved\s+to\s+Scratch\s+Book/gi, "saved an idea")
    .replace(/Scratch\s+Book/gi, "idea")
    .replace(/\b(?:a|an)\s+(?:idea\s+idea|Idea\s+idea)\b/gi, "an idea")
    .replace(/\ba\s+idea\b/gi, "an idea")
    .slice(0, 180);
}

async function readPlanner() {
  const planner = await readStored("planner-data", defaultPlanner());
  return {
    version: Number(planner?.version || 0),
    posts: Array.isArray(planner?.posts) ? planner.posts.map(normalizePost) : [],
    scratch: Array.isArray(planner?.scratch) ? planner.scratch.map(normalizeScratchEntry).slice(0, 500) : [],
    team: Array.isArray(planner?.team) ? planner.team : [],
    activity: Array.isArray(planner?.activity) ? planner.activity.map(item => ({ ...item, text: normalizeActivityText(item?.text) })).slice(0, 40) : [],
    settings: normalizeSettings(planner?.settings),
    updatedAt: planner?.updatedAt || null
  };
}

function nextTeamRoster(team, actor = {}) {
  if (!actor?.name) return team;
  const name = String(actor.name).slice(0, 80);
  const role = String(actor.role || "Admin").slice(0, 40);
  const existing = team.find(member => member.name.toLowerCase() === name.toLowerCase());
  if (existing) {
    return team.map(member => member === existing ? { ...member, role, lastSeenAt: new Date().toISOString() } : member);
  }
  return [{ name, role, lastSeenAt: new Date().toISOString() }, ...team].slice(0, 12);
}

function upsertTeamMember(planner, actor = {}) {
  planner.team = nextTeamRoster(planner.team, actor);
}

// The "recently active" roster (shown as "N teammates in this planner") only
// ever got refreshed by legacy whole-document writes — every row-storage
// save (which is every ordinary save now that writes are active) never
// touched it, so it went stale the moment someone's activity was entirely
// row-storage saves. Reads/writes just the `team` field of the legacy
// document via readStoredField/writeStoredField rather than the whole
// planner-data document, which real production data has grown to hundreds
// of KB — doing a full read+write here on every single save would undo the
// egress fix made for exactly this class of cost. Best-effort: this is a
// cosmetic presence indicator, never worth failing an actual content save
// over.
async function touchTeamPresence(actor) {
  if (!actor?.name) return;
  try {
    const currentTeam = await readStoredField("planner-data", "team", []);
    const nextTeam = nextTeamRoster(Array.isArray(currentTeam) ? currentTeam : [], actor);
    await writeStoredField("planner-data", "team", nextTeam);
  } catch {}
}

function addActivity(planner, text) {
  if (!text) return;
  const activity = {
    id: crypto.randomUUID(),
    text: normalizeActivityText(text),
    at: new Date().toISOString(),
    reversible: false,
    rollbackId: null
  };
  planner.activity.unshift(activity);
  planner.activity = planner.activity.slice(0, 40);
  return activity;
}

function addReversibleActivity(planner, text) {
  const activity = addActivity(planner, text);
  if (activity) {
    activity.reversible = true;
    activity.rollbackId = activity.id;
  }
  return activity;
}

async function withPlannerMutation(fn) {
  const previous = plannerMutationQueue;
  let release;
  plannerMutationQueue = new Promise(resolve => { release = resolve; });
  await previous;
  try {
    return await fn();
  } finally {
    release();
  }
}

function plannerSnapshot(planner) {
  return JSON.parse(JSON.stringify({
    posts: planner.posts,
    scratch: planner.scratch,
    team: planner.team,
    settings: planner.settings
  }));
}

async function readRollbackHistory() {
  const history = await readStored("planner-rollback-history", []);
  return Array.isArray(history) ? history.slice(0, ROLLBACK_HISTORY_LIMIT) : [];
}

async function writeRollbackHistory(history) {
  return writeStored("planner-rollback-history", history.slice(0, ROLLBACK_HISTORY_LIMIT));
}

async function saveRollbackSnapshot(snapshot, activity, restoreVersion, restoreUpdatedAt) {
  if (!snapshot || !activity?.rollbackId) return;
  const history = await readRollbackHistory();
  history.unshift({
    id: activity.rollbackId,
    activityId: activity.id,
    snapshot,
    restoreVersion,
    restoreUpdatedAt,
    createdAt: activity.at
  });
  await writeRollbackHistory(history);
}

async function writePlanner(nextPlanner, { incrementVersion = true, rollbackSnapshot = null, rollbackActivity = null } = {}) {
  const normalized = {
    version: Number(nextPlanner?.version || 0) + (incrementVersion ? 1 : 0),
    posts: Array.isArray(nextPlanner?.posts) ? nextPlanner.posts.map(normalizePost) : [],
    scratch: Array.isArray(nextPlanner?.scratch) ? nextPlanner.scratch.map(normalizeScratchEntry).slice(0, 500) : [],
    team: Array.isArray(nextPlanner?.team) ? nextPlanner.team : [],
    activity: Array.isArray(nextPlanner?.activity) ? nextPlanner.activity.map(item => ({ ...item, text: normalizeActivityText(item?.text) })).slice(0, 40) : [],
    settings: normalizeSettings(nextPlanner?.settings),
    updatedAt: new Date().toISOString()
  };
  const saved = await writeStored("planner-data", normalized);
  if (rollbackSnapshot && rollbackActivity) await saveRollbackSnapshot(rollbackSnapshot, rollbackActivity, saved.version, saved.updatedAt);
  return saved;
}
function mergeInstagramPosts(planner, media, actorName = "Instagram sync") {
  const byMeta = new Map(planner.posts.filter(post => post.metaId).map(post => [post.metaId, post]));
  for (const item of media) {
    const image = item.thumbnail_url || item.media_url;
    if (!image) continue;
    const normalized = normalizePost({
      id: byMeta.get(item.id)?.id || crypto.randomUUID(),
      metaId: item.id,
      image,
      status: "posted",
      approval: "approved",
      type: item.media_type || "IMAGE",
      date: (item.timestamp || "").slice(0, 10),
      time: item.timestamp ? new Date(item.timestamp).toISOString().slice(11, 16) : "",
      scheduleState: "scheduled",
      caption: item.caption || "",
      notes: "Synced from Instagram",
      comments: byMeta.get(item.id)?.comments || [],
      timestamp: item.timestamp || "",
      permalink: item.permalink || "",
      updatedBy: actorName,
      updatedAt: new Date().toISOString()
    });
    const existing = byMeta.get(item.id);
    if (existing) Object.assign(existing, normalized);
    else planner.posts.push(normalized);
  }
}

let plannerRepositoryPromise;

// Lazily builds the row-storage repository the first time it's needed.
// Returns null when direct Postgres isn't configured — the repository
// requires a real Postgres client and never falls back to the Supabase
// REST/local-file paths used by the legacy planner_store document.
async function getPlannerRepository() {
  if (!hasDirectDatabase()) return null;
  if (!plannerRepositoryPromise) {
    plannerRepositoryPromise = getDatabaseClient()
      .then(async sql => {
        const repository = createPlannerRepository({ sql });
        await repository.ensureSchema();
        return repository;
      })
      .catch(error => {
        // Don't cache a failed connection attempt forever — let the next
        // health check retry instead of permanently reporting unavailable.
        plannerRepositoryPromise = undefined;
        throw error;
      });
  }
  return plannerRepositoryPromise;
}

// Returns null when row storage isn't fully enabled/configured/verified, so
// callers can fall back to the legacy whole-document path without a
// special case for "flag off" vs "Postgres unavailable" vs "migration not
// yet reviewed" — all of those just mean "no service." The flag alone is
// deliberately not trusted: hasVerifiedMigrationParity() re-checks against
// planner_migrations on every call, so someone flipping the env var before
// running (or after a failed) migration can't accidentally serve reads
// from row tables that don't yet match the legacy document. Reads stay on
// the legacy document until row writes are active too; otherwise a legacy
// fallback write (for example, a reorder) would be invisible on the next
// row-backed page load.
async function getPlannerReadService() {
  if (!PLANNER_ROW_STORAGE_ENABLED || !PLANNER_ROW_WRITES_ENABLED) return null;
  const repository = await getPlannerRepository();
  if (!repository) return null;
  if (!(await repository.hasVerifiedMigrationParity())) return null;
  return createPlannerService({ repository });
}

// Writes are a second, separate activation stage: PLANNER_ROW_WRITES_ENABLED
// only takes effect once the read-side service above is already active
// (verified migration parity included), matching "enable writes only after
// row-read parity is accepted."
async function getPlannerWriteService() {
  if (!PLANNER_ROW_WRITES_ENABLED) return null;
  return getPlannerReadService();
}

// Task 10 observability: a safe operation log for judging whether row
// storage is ready to have its legacy fallback retired. Deliberately
// carries only these four fields — never captions, media URLs,
// credentials, cookies, request bodies, or passwords, none of which this
// function ever receives in the first place, so there's nothing to
// accidentally include no matter what a caller passes as `operation`.
export function buildPlannerDiagnostic({ operation, startedAt, outcome }) {
  return {
    operation: String(operation || "").slice(0, 80),
    durationMs: Date.now() - startedAt,
    outcome: String(outcome || "").slice(0, 40),
    flags: { rowStorageEnabled: PLANNER_ROW_STORAGE_ENABLED, rowWritesEnabled: PLANNER_ROW_WRITES_ENABLED }
  };
}

function logPlannerDiagnostic(entry) {
  console.log(JSON.stringify({ plannerDiagnostic: entry }));
}

// Times one row-storage operation and logs its outcome. `fn` returns
// either a plain result (outcome "ok") or a `{ error }` shape (outcome is
// that error string) — the same convention every planner-service method
// already uses, so call sites don't need to compute outcome themselves.
async function withPlannerDiagnostics(operation, fn) {
  const startedAt = Date.now();
  try {
    const result = await fn();
    logPlannerDiagnostic(buildPlannerDiagnostic({ operation, startedAt, outcome: result?.error || "ok" }));
    return result;
  } catch (error) {
    logPlannerDiagnostic(buildPlannerDiagnostic({ operation, startedAt, outcome: "exception" }));
    throw error;
  }
}

// Never throws: an unreachable/misconfigured Postgres is reported as
// rowSchemaReady: false (a safe service-unavailable signal), not a 500.
async function plannerRowSchemaHealth() {
  try {
    const repository = await getPlannerRepository();
    if (!repository) return { rowSchemaReady: false };
    const result = await repository.health();
    return { rowSchemaReady: result?.rowSchemaReady };
  } catch {
    return { rowSchemaReady: false };
  }
}

export async function handleRequest(req, res) {
  try {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
    if (IS_PRODUCTION) res.setHeader("Strict-Transport-Security", HSTS);
    const url = new URL(req.url, `http://${req.headers.host}`);
    // Vercel rewrites requests to the single API function. Preserve the
    // original application path so /auth/* and /api/* routes remain distinct.
    const routedPath = url.searchParams.get("__path");
    if (routedPath) {
      url.pathname = routedPath.startsWith("/") ? routedPath : `/${routedPath}`;
      url.searchParams.delete("__path");
    }
    let users = await readUsers();
    if (!users.length) users = await seedDefaultUsers();
    const account = userFromSession(req, users);

    if (url.pathname === "/auth/login" && req.method === "POST") {
      const body = await readBody(req);
      const login = String(body.login || body.name || "").trim().toLowerCase();
      let user = users.find(item => item.name.toLowerCase() === login);
      const lockedMs = loginLockRemainingMs(user);
      if (lockedMs > 0) {
        res.setHeader("Retry-After", String(Math.ceil(lockedMs / 1000)));
        return sendJson(res, 429, {error: `Too many failed sign-in attempts. Try again in ${Math.ceil(lockedMs / 60000)} minute(s).`});
      }
      let valid = user ? passwordMatches(body.password, user.passwordHash) : (passwordMatches(body.password, DUMMY_PASSWORD_HASH), false);
      // Keep existing deployments working: the old shared password can create
      // the first Loren account, after which all sign-ins use named accounts.
      if (!user && !users.length && PLANNER_PASSWORD && passwordsMatch(body.password) && (!login || login === "loren")) {
        user = { id: crypto.randomUUID(), name: "Loren", role: "Admin", passwordHash: hashPassword(body.password), createdAt: new Date().toISOString() };
        await writeUsers([user]);
        valid = true;
      }
      if (!valid) {
        if (user) {
          recordLoginFailure(user);
          await writeUsers(users);
        }
        return sendJson(res, 401, {error: "That name or password didn’t match."});
      }
      if (user.loginFailures || user.loginWindowStart || user.loginLockedUntil) {
        clearLoginFailures(user);
        await writeUsers(users);
      }
      setAccountCookie(res, user);
      return sendJson(res, 200, {ok:true, user: publicUser(user)});
    }
    if (url.pathname === "/auth/register") return sendJson(res, 404, {error: "Account creation is disabled."});
    if (url.pathname === "/auth/logout" && req.method === "POST") {
      if (account) {
        revokeSessions(account);
        await writeUsers(users);
      }
      clearAccountCookie(res);
      return sendJson(res, 200, {ok:true});
    }
    if (url.pathname === "/api/auth/me" && req.method === "GET") {
      return sendJson(res, account ? 200 : 401, account ? { user: publicUser(account) } : { error: "Please sign in to the planner." });
    }
    if (url.pathname === "/api/auth/profile" && req.method === "PUT") {
      if (!account) return sendJson(res, 401, {error: "Please sign in to the planner."});
      const body = await readBody(req);
      const name = String(body.name || "").trim().slice(0, 80);
      // Roles are an authorization boundary: only an Admin may change one, and
      // never in a way that leaves the planner without an Admin.
      let role = account.role;
      if (ROLE_VALUES.includes(body.role) && body.role !== account.role) {
        if (account.role !== "Admin") return sendJson(res, 403, {error: "Only an Admin can change roles."});
        if (account.role === "Admin" && users.filter(item => item.role === "Admin").length <= 1) {
          return sendJson(res, 400, {error: "Cannot demote the last remaining Admin account."});
        }
        role = body.role;
      }
      const password = String(body.password || "");
      if (name.length < 2) return sendJson(res, 400, {error: "Enter a display name."});
      if (password && password.length < 8) return sendJson(res, 400, {error: "New passwords must have at least 8 characters."});
      if (password && passwordConfirmationMismatch(body)) return sendJson(res, 400, {error: "The passwords don't match."});
      if (users.some(item => item.id !== account.id && item.name.toLowerCase() === name.toLowerCase())) return sendJson(res, 409, {error: "That display name is already in use."});
      if (password && !passwordMatches(String(body.currentPassword || ""), account.passwordHash)) {
        return sendJson(res, 403, {error: "Enter your current password to set a new one."});
      }
      const credentialsChanged = Boolean(password) || role !== account.role;
      account.name = name;
      account.role = role;
      if (password) account.passwordHash = hashPassword(password);
      if (credentialsChanged) revokeSessions(account);
      await writeUsers(users);
      // Keep the caller signed in on this device; every other session is dropped.
      if (credentialsChanged) setAccountCookie(res, account);
      return sendJson(res, 200, {user: publicUser(account)});
    }

    if (url.pathname === "/api/team/members" && req.method === "GET") {
      if (!account) return sendJson(res, 401, { error: "Please sign in to the planner." });
      return sendJson(res, 200, { members: users.map(publicUser) });
    }

    if (url.pathname === "/api/team/members" && req.method === "POST") {
      if (!account) return sendJson(res, 401, { error: "Please sign in to the planner." });
      if (account.role !== "Admin") return sendJson(res, 403, { error: "Only an Admin can add team members." });
      const body = await readBody(req);
      const name = String(body.name || "").trim().slice(0, 80);
      const role = ROLE_VALUES.includes(body.role) ? body.role : "Assistant";
      const password = String(body.password || "");
      if (name.length < 2) return sendJson(res, 400, { error: "Enter a display name with at least 2 characters." });
      if (!password || password.length < 8) return sendJson(res, 400, { error: "Password must have at least 8 characters." });
      if (passwordConfirmationMismatch(body)) return sendJson(res, 400, { error: "The passwords don't match." });
      if (users.some(item => item.name.toLowerCase() === name.toLowerCase())) {
        return sendJson(res, 409, { error: "A team member with that name already exists." });
      }
      const newUser = {
        id: crypto.randomUUID(),
        name,
        role,
        passwordHash: hashPassword(password),
        createdAt: new Date().toISOString()
      };
      users.push(newUser);
      await writeUsers(users);

      const planner = await readPlanner();
      upsertTeamMember(planner, newUser);
      const rollbackSnapshot = plannerSnapshot(planner);
      const rollbackActivity = addReversibleActivity(planner, `${account.name} added ${name} (${role}) to the team`);
      await writePlanner(planner, { rollbackSnapshot, rollbackActivity });

      return sendJson(res, 201, { ok: true, member: publicUser(newUser) });
    }

    if (url.pathname.startsWith("/api/team/members/") && req.method === "PUT") {
      if (!account) return sendJson(res, 401, { error: "Please sign in to the planner." });
      if (account.role !== "Admin") return sendJson(res, 403, { error: "Only an Admin can edit team members." });
      const memberId = url.pathname.slice("/api/team/members/".length);
      const targetUser = users.find(item => item.id === memberId);
      if (!targetUser) return sendJson(res, 404, { error: "Team member not found." });

      const body = await readBody(req);
      const name = String(body.name || "").trim().slice(0, 80);
      const role = ROLE_VALUES.includes(body.role) ? body.role : targetUser.role;
      const password = String(body.password || "");

      if (name.length < 2) return sendJson(res, 400, { error: "Enter a display name with at least 2 characters." });
      if (password && password.length < 8) return sendJson(res, 400, { error: "New password must have at least 8 characters." });
      if (password && passwordConfirmationMismatch(body)) return sendJson(res, 400, { error: "The passwords don't match." });
      if (targetUser.role === "Admin" && role !== "Admin" && users.filter(item => item.role === "Admin").length <= 1) {
        return sendJson(res, 400, { error: "Cannot demote the last remaining Admin account." });
      }
      if (password && targetUser.id === account.id) {
        return sendJson(res, 400, { error: "Change your own password from Your Account settings, where your current password is required." });
      }
      if (users.some(item => item.id !== memberId && item.name.toLowerCase() === name.toLowerCase())) {
        return sendJson(res, 409, { error: "That display name is already in use by another team member." });
      }

      const oldName = targetUser.name;
      const planner = await readPlanner();
      const rollbackSnapshot = plannerSnapshot(planner);
      targetUser.name = name;
      const targetChanged = Boolean(password) || role !== targetUser.role;
      targetUser.role = role;
      if (password) { targetUser.passwordHash = hashPassword(password); clearLoginFailures(targetUser); }
      if (targetChanged) revokeSessions(targetUser);
      await writeUsers(users);
      if (targetChanged && targetUser.id === account.id) setAccountCookie(res, account);

      const existingTeamIdx = planner.team.findIndex(m => m.name.toLowerCase() === oldName.toLowerCase());
      if (existingTeamIdx >= 0) {
        planner.team[existingTeamIdx] = { name, role, lastSeenAt: planner.team[existingTeamIdx].lastSeenAt || new Date().toISOString() };
      } else {
        upsertTeamMember(planner, targetUser);
      }
      const rollbackActivity = addReversibleActivity(planner, `${account.name} updated team member ${name}`);
      await writePlanner(planner, { rollbackSnapshot, rollbackActivity });

      return sendJson(res, 200, { ok: true, member: publicUser(targetUser) });
    }

    if (url.pathname.startsWith("/api/team/members/") && req.method === "DELETE") {
      if (!account) return sendJson(res, 401, { error: "Please sign in to the planner." });
      if (account.role !== "Admin") return sendJson(res, 403, { error: "Only an Admin can remove team members." });
      const memberId = url.pathname.slice("/api/team/members/".length);
      const targetUser = users.find(item => item.id === memberId);
      if (!targetUser) return sendJson(res, 404, { error: "Team member not found." });

      if (targetUser.id === account.id) {
        return sendJson(res, 400, { error: "You cannot remove your own active account from settings." });
      }
      const adminCount = users.filter(item => item.role === "Admin").length;
      if (targetUser.role === "Admin" && adminCount <= 1) {
        return sendJson(res, 400, { error: "Cannot remove the last remaining Admin account." });
      }

      const planner = await readPlanner();
      const rollbackSnapshot = plannerSnapshot(planner);
      users = users.filter(item => item.id !== memberId);
      await writeUsers(users);

      planner.team = planner.team.filter(m => m.name.toLowerCase() !== targetUser.name.toLowerCase());
      const rollbackActivity = addReversibleActivity(planner, `${account.name} removed ${targetUser.name} from the team`);
      await writePlanner(planner, { rollbackSnapshot, rollbackActivity });

      return sendJson(res, 200, { ok: true, memberId });
    }
    // Scheduled backup (Vercel Cron sends "Authorization: Bearer $CRON_SECRET").
    // Never open: without CRON_SECRET configured the route refuses everyone.
    if (url.pathname === "/api/cron/backup" && (req.method === "GET" || req.method === "POST")) {
      const secret = process.env.CRON_SECRET || "";
      if (!secret) return sendJson(res, 503, { error: "CRON_SECRET is not configured." });
      const supplied = Buffer.from(String(req.headers.authorization || ""));
      const expected = Buffer.from(`Bearer ${secret}`);
      if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) return sendJson(res, 401, { error: "Unauthorized." });
      try {
        const result = await runBackup();
        console.log(`Backup complete: ${result.name} (${result.size} bytes, ${result.keys} keys, ${result.pruned} old removed)`);
        return sendJson(res, 200, { ok: true, name: result.name, size: result.size });
      } catch (error) {
        console.error("Scheduled backup failed:", error.message);
        return sendJson(res, error.code === "BACKUP_NOT_CONFIGURED" ? 503 : 500, { error: error.code === "BACKUP_NOT_CONFIGURED" ? error.message : "Backup failed. Check the server logs." });
      }
    }
    if (!account) {
      if (url.pathname.startsWith("/api/")) return sendJson(res, 401, {error: "Please sign in to the planner."});
      if (url.pathname !== "/login.html" && url.pathname !== "/login.js" && url.pathname !== "/auth/login") return redirect(res, "/login.html");
    }

    if (url.pathname === "/api/health/storage" && req.method === "GET") {
      if (!account) return sendJson(res, 401, { error: "Please sign in to the planner." });
      const { rowSchemaReady } = await plannerRowSchemaHealth();
      return sendJson(res, 200, { plannerStorage: storageMode(), rowSchemaReady });
    }

    if (url.pathname === "/api/admin/backup" && (req.method === "GET" || req.method === "POST")) {
      if (account.role !== "Admin") return sendJson(res, 403, { error: "Only an Admin can manage backups." });
      const config = backupConfig();
      if (!config.configured) return sendJson(res, 200, { configured: false, missing: config.missing, backups: [] });
      try {
        const client = await createR2Client();
        if (req.method === "POST") await runBackup({ client });
        const backups = (await listBackups(client, config.bucket)).reverse().slice(0, 10);
        return sendJson(res, 200, { configured: true, keep: config.keep, backups });
      } catch (error) {
        console.error("Backup request failed:", error.message);
        return sendJson(res, 502, { error: "Couldn't reach the backup bucket. Check the Cloudflare R2 settings." });
      }
    }

    if (url.pathname === "/api/admin/planner-row-migration" && req.method === "POST") {
      if (!account) return sendJson(res, 401, { error: "Please sign in to the planner." });
      if (account.role !== "Admin") return sendJson(res, 403, { error: "Only an Admin can run the planner row migration." });
      const body = await readBody(req);
      if (body.mode !== "shadow") return sendJson(res, 400, { error: "Only mode \"shadow\" is supported." });
      const repository = await getPlannerRepository();
      if (!repository) return sendJson(res, 503, { error: "Direct Postgres row storage is not configured in this environment." });
      const legacyPlanner = await readPlanner();
      const migration = await repository.migrateLegacyPlanner(legacyPlanner);
      const parity = await repository.compareLegacyPlanner(legacyPlanner);
      await repository.recordMigrationParity(migration.checksum, parity.ok);
      // Shadow mode only reports parity — it never flips PLANNER_ROW_STORAGE_ENABLED
      // or PLANNER_ROW_WRITES_ENABLED; that activation step is Task 9.
      return sendJson(res, 200, { migration, parity });
    }

    if (url.pathname === "/api/planner" && req.method === "GET") {
      const planner = await readPlanner();
      // Every reversible activity's rollback snapshot is a full deep clone
      // of the entire planner (see saveRollbackSnapshot) — with real
      // production content that made planner-rollback-history several
      // megabytes, and this route runs on every single page load. Only the
      // *existence* of a still-current snapshot is needed here (to decide
      // whether to show an Undo button), never its contents, so this reads
      // just the ids instead of the full history — see readStoredIds.
      const rollbackIds = new Set(await readStoredIds("planner-rollback-history"));
      planner.activity = planner.activity.map(item => ({
        ...item,
        reversible: Boolean(item.reversible && rollbackIds.has(item.rollbackId))
      }));
      // Once row storage is serving reads, it's the source of truth for
      // everything ordinary saves touch (assets/ideas/settings) — the
      // legacy document stops being written to the moment row storage
      // writes activate, so without this it would keep serving whatever
      // the planner looked like at migration time forever, no matter how
      // many reorders/edits/creates happened since (only ever patched over
      // live, in-memory, by that one browser tab's own delta poll — gone
      // on the next reload). Instagram-synced ("posted") content is the
      // one exception: /api/instagram/sync only ever writes the legacy
      // document, never row storage, so it's kept from there — everything
      // else comes from row storage.
      const plannerService = await getPlannerReadService();
      if (plannerService) {
        const snapshot = await plannerService.readSnapshot();
        const legacyPosted = planner.posts.filter(post => post.status === "posted");
        const legacyPostedIds = new Set(legacyPosted.map(post => post.id));
        planner.posts = [
          ...snapshot.posts
            .filter(post => !legacyPostedIds.has(post.id))
            .map(post => ({ ...normalizePost(post), gridSortKey: Number(post.gridSortKey) })),
          ...legacyPosted
        ];
        planner.scratch = snapshot.scratch.map(normalizeScratchEntry);
        if (snapshot.settings) planner.settings = snapshot.settings;
      }
      return sendJson(res, 200, planner);
    }

    if (url.pathname === "/api/planner/changes" && req.method === "GET") {
      if (!account) return sendJson(res, 401, { error: "Please sign in to the planner." });
      const plannerService = await getPlannerReadService();
      if (!plannerService) return sendJson(res, 503, { error: "Row storage is not enabled in this environment." });
      const since = Number(url.searchParams.get("since")) || 0;
      // Instagram-synced ("posted") content deliberately stays out of row
      // storage — see readSnapshot()'s comment in lib/planner-service.mjs —
      // so it never shows up in `changes` above. Without this, a tab left
      // open across an Instagram sync would never see the new posts until
      // it was reloaded. planner-data's `version` field (bumped by
      // writePlanner on every /api/instagram/sync) is a cheap signal for
      // "go fetch the legacy posted list again" without putting that
      // (potentially large) history into the live per-row change feed.
      const sinceLegacy = Number(url.searchParams.get("sinceLegacy")) || 0;
      const startedAt = Date.now();
      const [latest, legacyVersionRaw] = await Promise.all([
        plannerService.latestChangeToken(),
        readStoredField("planner-data", "version", 0)
      ]);
      const legacyVersion = Number(legacyVersionRaw) || 0;
      const legacyChanged = legacyVersion !== sinceLegacy;
      if (since >= latest && !legacyChanged) {
        logPlannerDiagnostic(buildPlannerDiagnostic({ operation: "planner.changes", startedAt, outcome: "not-modified" }));
        res.setHeader("ETag", `"seq-${latest}"`);
        res.writeHead(304);
        return res.end();
      }
      const { changes, nextToken } = since < latest ? await plannerService.changesSince(since) : { changes: [], nextToken: latest };
      logPlannerDiagnostic(buildPlannerDiagnostic({ operation: "planner.changes", startedAt, outcome: "ok" }));
      res.setHeader("ETag", `"seq-${nextToken}"`);
      return sendJson(res, 200, { changes, nextToken, legacyVersion });
    }

    // Once row storage is active, ordinary saves record activity into
    // planner_activity (see recordActivity in lib/planner-service.mjs)
    // instead of the legacy whole-document's `activity` array, which stops
    // being written to at that point (see PUT /api/planner above) — so the
    // Team Activity tab has to read from here instead once row storage is
    // serving reads, or every row-storage save would look like it never
    // happened in that tab.
    if (url.pathname === "/api/planner/activity" && req.method === "GET") {
      if (!account) return sendJson(res, 401, { error: "Please sign in to the planner." });
      const plannerService = await getPlannerReadService();
      if (!plannerService) return sendJson(res, 503, { error: "Row storage is not enabled in this environment." });
      const startedAt = Date.now();
      const activity = await plannerService.recentActivity();
      logPlannerDiagnostic(buildPlannerDiagnostic({ operation: "planner.activity", startedAt, outcome: "ok" }));
      return sendJson(res, 200, { activity });
    }

    if (url.pathname.startsWith("/api/planner/rollback/") && req.method === "POST") {
      if (!account) return sendJson(res, 401, { error: "Please sign in to the planner." });
      const activityId = decodeURIComponent(url.pathname.slice("/api/planner/rollback/".length));
      const body = await readBody(req);
      const planner = await readPlanner();
      const history = await readRollbackHistory();
      const record = history.find(item => item.id === activityId);
      if (!record) return sendJson(res, 404, { error: "That activity can no longer be undone." });
      if (Number(body.version) !== planner.version || Number(record.restoreVersion) !== planner.version || (record.restoreUpdatedAt && record.restoreUpdatedAt !== planner.updatedAt)) {
        return sendJson(res, 409, { error: "This activity is no longer the latest planner change. Refresh to review the latest activity.", planner });
      }
      const original = planner.activity.find(item => item.id === record.activityId);
      const restored = {
        ...planner,
        ...record.snapshot,
        activity: planner.activity
      };
      const rollbackActivity = addActivity(restored, `${account.name} undid “${original?.text || "a recent activity"}”`);
      const saved = await writePlanner(restored);
      await writeRollbackHistory(history.filter(item => item.id !== activityId));
      return sendJson(res, 200, { ok: true, planner: saved, activity: rollbackActivity });
    }

    if (url.pathname === "/api/planner/bootstrap" && req.method === "POST") {
      const body = await readBody(req);
      const planner = await readPlanner();
      if (!planner.posts.length && Array.isArray(body.seedPosts) && body.seedPosts.length) {
        const rollbackSnapshot = plannerSnapshot(planner);
        planner.posts = body.seedPosts.map(normalizePost);
        upsertTeamMember(planner, body.actor);
        const rollbackActivity = addReversibleActivity(planner, `${body?.actor?.name || "Team"} started the shared planner`);
        return sendJson(res, 200, await writePlanner(planner, { rollbackSnapshot, rollbackActivity }));
      }
      if (body?.actor?.name) {
        upsertTeamMember(planner, body.actor);
        // Page-load bootstrap must not rewrite an existing planner. A stale
        // tab could otherwise replace newer captions or edits with its old copy.
        return sendJson(res, 200, planner);
      }
      return sendJson(res, 200, planner);
    }

    if (url.pathname === "/api/planner" && req.method === "PUT") {
      const body = await readBody(req);
      // Once row writes are active, this whole-document save is retired
      // from normal UI flows — every route above it now saves one row at a
      // time. It still exists for an explicit, authenticated administrator
      // import (adminImport: true), never for an ordinary client save.
      const plannerServiceForImport = await getPlannerWriteService();
      if (plannerServiceForImport && !(account?.role === "Admin" && body.adminImport === true)) {
        return sendJson(res, 403, { error: "Whole-planner saves are disabled. This planner now saves each change individually." });
      }
      const planner = await readPlanner();
      if (Number.isFinite(Number(body.version)) && Number(body.version) !== planner.version) {
        return sendJson(res, 409, { error: "This planner changed in another browser. Refresh to review the latest version before saving.", planner });
      }
      const rollbackSnapshot = plannerSnapshot(planner);
      const previousUrls = new Set(planner.posts.flatMap(postBlobUrls));
      planner.posts = Array.isArray(body.posts) ? body.posts.map(post => normalizePost({ ...post, updatedBy: body?.actor?.name || post.updatedBy })) : planner.posts;
      planner.scratch = Array.isArray(body.scratch) ? body.scratch.map(entry => normalizeScratchEntry({ ...entry, updatedBy: body?.actor?.name || entry.updatedBy })) : planner.scratch;
      const nextUrls = new Set(planner.posts.flatMap(postBlobUrls));
      await Promise.all([...previousUrls].filter(url => !nextUrls.has(url)).map(deleteBlobUrl));
      planner.settings = normalizeSettings(body.settings || planner.settings);
      const automationChanges = applyWorkflowAutomations(planner, planner.settings.workflowAutomations);
      upsertTeamMember(planner, body.actor);
      const rollbackActivity = body.reason ? addReversibleActivity(planner, `${body?.actor?.name || "Team"} ${body.reason}`) : null;
      if (automationChanges) addActivity(planner, `${body?.actor?.name || "Team"} automatically assigned ${automationChanges} workflow ${automationChanges === 1 ? "task" : "tasks"}`);
      const saved = await writePlanner(planner, { rollbackSnapshot: rollbackActivity ? rollbackSnapshot : null, rollbackActivity });
      // An Admin restoring a backup while row storage is active: the legacy
      // write above keeps the whole-document audit trail intact, but GET
      // /api/planner sources posts/scratch/settings from row storage once
      // it's serving reads — without also replacing that, the restore
      // would report success here and then have no visible effect on the
      // next load, forever (see replaceAllFromImport for why this is a
      // deliberate overwrite rather than the one-way migration guard).
      if (plannerServiceForImport) {
        await plannerServiceForImport.importPlanner({
          posts: planner.posts, scratch: planner.scratch, settings: planner.settings,
          actor: body?.actor?.name || account?.name || ""
        });
      }
      return sendJson(res, 200, saved);
    }

    if (url.pathname === "/api/instagram/status") {
      const session = await readSession();
      console.log("Instagram status session present:", Boolean(session.access_token));
      if (!session.access_token) {
        return sendJson(res, 200, publicInstagramStatus(session, {redirect_uri: REDIRECT_URI}));
      }
      try {
        const profile = await getInstagramProfile(session.access_token);
        return sendJson(res, 200, publicInstagramStatus(session, {profile}));
      } catch (e) {
        console.error("Instagram profile lookup failed:", e.message);
        return sendJson(res, 200, publicInstagramStatus(session, instagramConnectionError(e)));
      }
    }

    if (url.pathname === "/api/canva/status" && req.method === "GET") {
      const session = await readCanvaSession(account.id);
      return sendJson(res, 200, { configured: Boolean(CANVA_CLIENT_ID && CANVA_CLIENT_SECRET), connected: Boolean(session.access_token), last_synced_at: session.last_synced_at || null });
    }

    if (url.pathname === "/api/canva/preview" && req.method === "POST") {
      const body = await readBody(req);
      const designId = String(body.designId || canvaDesignId(body.canvaUrl) || "").slice(0, 200);
      if (!designId) return sendJson(res, 400, { error: "Paste a Canva design link (the link should contain /design/...)." });
      const token = await canvaAccessToken(account.id);
      if (!token) return sendJson(res, 503, { error: "Connect Canva in Settings before refreshing previews." });
      const available = await canvaExportFormats(designId, token);
      const contentType = canvaContentType({
        pageCount: body.pageCount,
        designTypes: Array.isArray(body.designTypes) ? body.designTypes : [],
        doctypeName: body.doctypeName,
        formats: available.formats
      });
      const formatType = contentType === "video" ? "mp4" : "jpg";
      const mediaType = contentType === "video" ? "video" : "image";
      const exported = contentType === "carousel"
        ? await exportCanvaFiles(designId, token, "jpg")
        : [await exportCanvaFile(designId, token, formatType)];
      const previewUrl = exported[0];
      const session = await readCanvaSession(account.id);
      await writeCanvaSession(account.id, { ...session, last_synced_at: new Date().toISOString() });
      return sendJson(res, 200, { previewUrl, images: contentType === "carousel" ? exported : undefined, mediaType, contentType });
    }

    if (url.pathname === "/api/canva/video" && req.method === "POST") {
      const body = await readBody(req);
      const designId = String(body.designId || "").slice(0, 200);
      if (!designId) return sendJson(res, 400, { error: "A Canva design ID is required." });
      const token = await canvaAccessToken(account.id);
      if (!token) return sendJson(res, 503, { error: "Connect Canva in Settings before importing videos." });
      const videoUrl = await exportCanvaFile(designId, token, "mp4");
      return sendJson(res, 200, { videoUrl });
    }

    if (url.pathname === "/api/canva/designs" && req.method === "GET") {
      const token = await canvaAccessToken(account.id);
      if (!token) return sendJson(res, 503, { error: "Connect Canva in Settings before browsing designs." });
      const params = new URLSearchParams({ limit: "50", sort_by: "modified_descending", ownership: "any" });
      const query = url.searchParams.get("query");
      if (query) params.set("query", query.slice(0, 255));
      const data = await fetchJson(`https://api.canva.com/rest/v1/designs?${params}`, { headers: { Authorization: `Bearer ${token}` } });
      return sendJson(res, 200, { designs: (data.items || []).map(design => ({ id: design.id, title: design.title || "Untitled design", updatedAt: design.updated_at || null, thumbnail: design.thumbnail?.url || "", editUrl: design.urls?.edit_url || "", viewUrl: design.urls?.view_url || "", doctypeName: design.doctype_name || "", designTypes: Array.isArray(design.design_types) ? design.design_types : [], pageCount: design.page_count || 0 })), continuation: data.continuation || null });
    }

    if (url.pathname.startsWith("/api/instagram/image/") && req.method === "GET") {
      const id = url.pathname.slice("/api/instagram/image/".length);
      if (!/^\d+$/.test(id)) return sendJson(res, 400, { error: "Invalid Instagram media id." });
      const session = await readSession();
      if (!session.access_token) return sendJson(res, 401, { error: "Instagram is not connected yet." });
      const mediaUrl = new URL(`https://graph.instagram.com/${API_VERSION}/${id}`);
      mediaUrl.searchParams.set("fields", "media_type,media_url,thumbnail_url");
      mediaUrl.searchParams.set("access_token", session.access_token);
      let media;
      try {
        media = await fetchJson(mediaUrl);
      } catch (error) {
        const connection = instagramConnectionError(error);
        return sendJson(res, connection.requiresReconnect ? 401 : 502, { error: connection.error, requiresReconnect: connection.requiresReconnect });
      }
      const imageUrl = media.thumbnail_url || (media.media_type !== "VIDEO" ? media.media_url : "");
      if (!imageUrl) return sendJson(res, 404, { error: "Instagram photo is unavailable." });
      const response = await fetch(imageUrl);
      if (!response.ok) return sendJson(res, 502, { error: "Instagram photo could not be loaded." });
      const contentType = response.headers.get("content-type") || "";
      if (!contentType.startsWith("image/")) return sendJson(res, 502, { error: "Instagram did not return a photo." });
      // A day of browser caching (and a week of stale-while-revalidate) keeps the
// ~1,000 Instagram tiles from re-streaming through a serverless function on
// every page load; the proxy always resolves a fresh media_url on a miss.
      res.writeHead(200, { "Content-Type": contentType, "Cache-Control": "private, max-age=86400, stale-while-revalidate=604800" });
      return res.end(Buffer.from(await response.arrayBuffer()));
    }

    if (url.pathname === "/api/instagram/media") {
      const session = await readSession();
      if (!session.access_token) return sendJson(res, 401, {error:"Instagram is not connected yet."});
      const [profile, media] = await Promise.all([
        getInstagramProfile(session.access_token),
        getInstagramMedia(session.access_token)
      ]);
      return sendJson(res, 200, {profile, media});
    }

    if (url.pathname === "/api/instagram/sync" && req.method === "POST") {
      const session = await readSession();
      console.log("Instagram sync session present:", Boolean(session.access_token));
      if (!session.access_token) return sendJson(res, 401, {error:"Instagram is not connected yet."});
      const body = await readBody(req);
      // Fetch from Instagram first, then read-merge-write the planner in one
      // short serialized step, so a change made while we waited on Instagram
      // (for example clearing posted pictures) is not overwritten.
      const [profile, media] = await Promise.all([
        getInstagramProfile(session.access_token),
        getInstagramMedia(session.access_token)
      ]);
      const saved = await withPlannerMutation(async () => {
        const planner = await readPlanner();
        upsertTeamMember(planner, body.actor);
        mergeInstagramPosts(planner, media, body?.actor?.name || "Instagram sync");
        addActivity(planner, `${body?.actor?.name || "Team"} synced Instagram`);
        return writePlanner(planner);
      });
      await writeSession({...session, last_synced_at: new Date().toISOString()});
      return sendJson(res, 200, { profile, mediaCount: media.length, planner: saved });
    }

    if (url.pathname.startsWith("/api/assets/") && req.method === "PATCH") {
      const body = await readBody(req);
      const assetId = url.pathname.split("/").pop();
      const plannerService = await getPlannerWriteService();
      if (plannerService) {
        const result = await withPlannerDiagnostics("asset.patch", () => plannerService.patchAsset({
          id: assetId, revision: body.revision, changes: body.changes,
          forceFields: Array.isArray(body.forceFields) ? body.forceFields : [],
          actor: body.actor || account, reason: body.reason
        }));
        if (result.error === "not-found") return sendJson(res, 404, { error: "This asset was removed by a teammate." });
        if (result.error === "no-changes") return sendJson(res, 400, { error: "Choose at least one asset field to update." });
        if (result.error === "conflict") return sendJson(res, 409, { error: "This asset changed while you were editing it.", code: "ASSET_FIELD_CONFLICT", asset: result.asset, conflicts: result.conflicts });
        await touchTeamPresence(body.actor || account);
        return sendJson(res, 200, { asset: result.asset, merged: result.merged });
      }
      return withPlannerMutation(async () => {
        const planner = await readPlanner();
        const post = planner.posts.find(item => item.id === assetId);
        if (!post) return sendJson(res, 404, { error: "This asset was removed by a teammate." });
        const changes = normalizeAssetChanges(body.changes);
        if (!Object.keys(changes).length) return sendJson(res, 400, { error: "Choose at least one asset field to update." });
        const submittedRevision = Number(body.revision) || 1;
        const conflicts = assetConflicts(post, submittedRevision, changes);
        const forceFields = Array.isArray(body.forceFields) ? body.forceFields : [];
        const unforcedConflicts = Object.keys(conflicts).filter(field => !forceFields.includes(field));
        if (unforcedConflicts.length > 0) {
          return sendJson(res, 409, { error: "This asset changed while you were editing it.", code: "ASSET_FIELD_CONFLICT", asset: post, conflicts });
        }
        const updatedPost = applyAssetChanges(post, changes, body.actor || account, new Date().toISOString());
        const postIndex = planner.posts.findIndex(item => item.id === post.id);
        planner.posts[postIndex] = updatedPost;
        upsertTeamMember(planner, body.actor || account);
        addActivity(planner, body.reason ? `${body?.actor?.name || account?.name || "Team"} ${body.reason}` : `${body?.actor?.name || account?.name || "Team"} updated planned content`);
        await writePlanner(planner, { incrementVersion: false });
        return sendJson(res, 200, { asset: updatedPost, merged: submittedRevision !== post.revision });
      });
    }

    if (url.pathname === "/api/planner/assets" && req.method === "POST") {
      if (!account) return sendJson(res, 401, { error: "Please sign in to the planner." });
      const plannerService = await getPlannerWriteService();
      if (!plannerService) return sendJson(res, 503, { error: "Row storage is not enabled in this environment." });
      const body = await readBody(req);
      if (!body?.asset || typeof body.asset !== "object") return sendJson(res, 400, { error: "An asset payload is required." });
      const result = await withPlannerDiagnostics("asset.create", () => plannerService.createAsset({ asset: body.asset, actor: body.actor || account, reason: body.reason }));
      if (result.error === "id-in-use") return sendJson(res, 409, { error: "An asset with that id already exists." });
      await touchTeamPresence(body.actor || account);
      return sendJson(res, 201, { asset: result.asset });
    }

    if (url.pathname.startsWith("/api/assets/") && req.method === "DELETE") {
      if (!account) return sendJson(res, 401, { error: "Please sign in to the planner." });
      const plannerService = await getPlannerWriteService();
      if (!plannerService) return sendJson(res, 503, { error: "Row storage is not enabled in this environment." });
      const assetId = url.pathname.slice("/api/assets/".length);
      const body = await readBody(req);
      const result = await withPlannerDiagnostics("asset.delete", () => plannerService.deleteAsset({ id: assetId, actor: body.actor || account, reason: body.reason }));
      if (result.error === "not-found") return sendJson(res, 404, { error: "This asset was already removed." });
      await touchTeamPresence(body.actor || account);
      return sendJson(res, 200, { ok: true, id: result.id });
    }

    if (url.pathname.startsWith("/api/assets/") && url.pathname.endsWith("/reorder") && req.method === "POST") {
      if (!account) return sendJson(res, 401, { error: "Please sign in to the planner." });
      const plannerService = await getPlannerWriteService();
      if (!plannerService) return sendJson(res, 503, { error: "Row storage is not enabled in this environment." });
      const assetId = url.pathname.split("/")[3];
      const body = await readBody(req);
      const result = await withPlannerDiagnostics("asset.reorder", () => plannerService.reorderAsset({
        id: assetId, beforeId: body.beforeId || null, afterId: body.afterId || null, actor: body.actor || account
      }));
      if (result.error === "not-found") return sendJson(res, 404, { error: "This asset was removed by a teammate." });
      if (result.error === "neighbor-not-found") return sendJson(res, 409, { error: "The grid changed while you were dragging. Refresh to see the latest order." });
      await touchTeamPresence(body.actor || account);
      return sendJson(res, 200, { asset: result.asset, affected: result.affected, changeToken: result.changeToken });
    }

    if (url.pathname === "/api/ideas" && req.method === "POST") {
      if (!account) return sendJson(res, 401, { error: "Please sign in to the planner." });
      const plannerService = await getPlannerWriteService();
      if (!plannerService) return sendJson(res, 503, { error: "Row storage is not enabled in this environment." });
      const body = await readBody(req);
      if (!body?.idea || typeof body.idea !== "object") return sendJson(res, 400, { error: "An idea payload is required." });
      const result = await withPlannerDiagnostics("idea.create", () => plannerService.createIdea({ idea: body.idea, actor: body.actor || account, reason: body.reason }));
      await touchTeamPresence(body.actor || account);
      return sendJson(res, 201, { idea: result.idea, revision: result.revision });
    }

    if (url.pathname.startsWith("/api/ideas/") && req.method === "PATCH") {
      if (!account) return sendJson(res, 401, { error: "Please sign in to the planner." });
      const plannerService = await getPlannerWriteService();
      if (!plannerService) return sendJson(res, 503, { error: "Row storage is not enabled in this environment." });
      const ideaId = url.pathname.slice("/api/ideas/".length);
      const body = await readBody(req);
      const result = await withPlannerDiagnostics("idea.patch", () => plannerService.patchIdea({ id: ideaId, revision: body.revision, changes: body.changes || {}, actor: body.actor || account, reason: body.reason }));
      if (result.error === "not-found") return sendJson(res, 404, { error: "This idea was removed by a teammate." });
      if (result.error === "conflict") return sendJson(res, 409, { error: "This idea changed while you were editing it.", code: "IDEA_CONFLICT", idea: result.idea, revision: result.revision });
      await touchTeamPresence(body.actor || account);
      return sendJson(res, 200, { idea: result.idea, revision: result.revision });
    }

    if (url.pathname.startsWith("/api/ideas/") && req.method === "DELETE") {
      if (!account) return sendJson(res, 401, { error: "Please sign in to the planner." });
      const plannerService = await getPlannerWriteService();
      if (!plannerService) return sendJson(res, 503, { error: "Row storage is not enabled in this environment." });
      const ideaId = url.pathname.slice("/api/ideas/".length);
      const body = await readBody(req);
      const result = await withPlannerDiagnostics("idea.delete", () => plannerService.deleteIdea({ id: ideaId, actor: body.actor || account, reason: body.reason }));
      if (result.error === "not-found") return sendJson(res, 404, { error: "This idea was already removed." });
      await touchTeamPresence(body.actor || account);
      return sendJson(res, 200, { ok: true, id: result.id });
    }

    if (url.pathname === "/api/settings" && req.method === "PATCH") {
      if (!account) return sendJson(res, 401, { error: "Please sign in to the planner." });
      const plannerService = await getPlannerWriteService();
      if (!plannerService) return sendJson(res, 503, { error: "Row storage is not enabled in this environment." });
      const body = await readBody(req);
      const result = await withPlannerDiagnostics("settings.patch", () => plannerService.patchSettings({ revision: body.revision, changes: body.changes || {}, actor: body.actor || account }));
      if (result.error === "conflict") return sendJson(res, 409, { error: "Settings changed in another browser.", code: "SETTINGS_CONFLICT", settings: result.settings, revision: result.revision });
      await touchTeamPresence(body.actor || account);
      return sendJson(res, 200, { settings: result.settings, revision: result.revision });
    }

    if (url.pathname.startsWith("/api/activity/") && url.pathname.endsWith("/undo") && req.method === "POST") {
      if (!account) return sendJson(res, 401, { error: "Please sign in to the planner." });
      const plannerService = await getPlannerWriteService();
      if (!plannerService) return sendJson(res, 503, { error: "Row storage is not enabled in this environment." });
      const activityId = url.pathname.split("/")[3];
      const result = await withPlannerDiagnostics("activity.undo", () => plannerService.undoActivity({ id: activityId, actor: account }));
      if (result.error === "not-found") return sendJson(res, 404, { error: "That activity could no longer be found." });
      if (result.error === "not-reversible") return sendJson(res, 400, { error: "This activity can no longer be undone.", code: "UNDO_NOT_REVERSIBLE" });
      if (result.error === "stale") return sendJson(res, 409, { error: "This item changed after that action and can no longer be safely undone.", code: "UNDO_STALE" });
      await touchTeamPresence(account);
      return sendJson(res, 200, result);
    }

    if (url.pathname === "/api/assets/upload-token" && req.method === "POST") {
      if (!process.env.BLOB_READ_WRITE_TOKEN) {
        return sendJson(res, 503, { error: "Vercel Blob is not connected to this production environment. Add BLOB_READ_WRITE_TOKEN under Production environment variables, then redeploy." });
      }
      const body = await readBody(req);
      try {
        const usage = await blobUsage();
        const responseBody = await handleUpload({
          body,
          request: req,
          onBeforeGenerateToken: async (pathname, clientPayload) => {
            const options = uploadTokenOptions(pathname, clientPayload, usage);
            // Count it now; an upload that never completes is corrected by the next recount.
            const { size } = parseUploadPayload(clientPayload);
            if (size) recordBlobUsageDelta(size);
            return options;
          }
        });
        return sendJson(res, 200, responseBody);
      } catch (error) {
        return sendJson(res, 400, { error: error.message || "Could not start the upload." });
      }
    }

    if (url.pathname === "/api/assets" && req.method === "POST") {
      const body = await readBody(req);
      const match = String(body?.data || "").match(/^data:([^;]+);base64,(.+)$/s);
      if (!match) return sendJson(res, 400, { error: "Please choose a valid image or video file." });
      const mime = match[1].toLowerCase();
      if (!isSafeMediaMime(mime)) return sendJson(res, 400, { error: "Only images and reels are supported (SVG files aren't allowed)." });
      const bytes = Buffer.from(match[2], "base64");
      if (bytes.length > 30 * 1024 * 1024) return sendJson(res, 413, { error: "Assets must be 30 MB or smaller." });
      const ext = mime === "video/quicktime" ? "mov" : (mime.split("/")[1] || "bin").replace(/[^a-z0-9]/g, "");
      const filename = `${crypto.randomUUID()}.${ext}`;
      const blob = await blobClient();
      if (process.env.VERCEL && !blob) {
        return sendJson(res, 503, { error: "Vercel Blob is not connected to this production environment. Add BLOB_READ_WRITE_TOKEN under Production environment variables, then redeploy." });
      }
      if (blob) {
        try {
          const usage = await blobUsage();
          if (usage.usedBytes + bytes.length > usage.limitBytes) {
            return sendJson(res, 413, { error: `Storage limit reached. ${Math.max(0, usage.limitBytes - usage.usedBytes)} bytes remain.` });
          }
          const saved = await blob.put(`planner/${filename}`, bytes, { access: "public", contentType: mime, addRandomSuffix: false });
          recordBlobUsageDelta(bytes.length);
          return sendJson(res, 201, { url: saved.url, kind: mime.startsWith("video/") ? "video" : "image", storage: "blob" });
        } catch (error) {
          return sendJson(res, 503, { error: `Vercel Blob isn't responding right now (${error.message}). Check that the Blob store still exists and BLOB_READ_WRITE_TOKEN is still valid — a plan downgrade can revoke both.` });
        }
      }
      try {
        fs.mkdirSync(uploadsDir, { recursive: true });
        fs.writeFileSync(path.join(uploadsDir, filename), bytes);
        return sendJson(res, 201, { url: `/uploads/${filename}`, kind: mime.startsWith("video/") ? "video" : "image", storage: "server" });
      } catch (error) {
        if (!["EROFS", "EACCES", "ENOENT"].includes(error.code)) throw error;
        return sendJson(res, 201, { url: body.data, kind: mime.startsWith("video/") ? "video" : "image", storage: "planner" });
      }
    }

    if (url.pathname === "/api/storage/cleanup" && req.method === "GET") {
      if (!account) return sendJson(res, 401, { error: "Please sign in to the planner." });
      try {
        return sendJson(res, 200, await storageCleanup.scan({}));
      } catch (error) {
        return sendJson(res, 503, { error: `Vercel Blob isn't responding right now (${error.message}). Check that the Blob store still exists and BLOB_READ_WRITE_TOKEN is still valid — a plan downgrade can revoke both.` });
      }
    }

    if (url.pathname === "/api/storage/cleanup" && req.method === "POST") {
      if (!account) return sendJson(res, 401, { error: "Please sign in to the planner." });
      const body = await readBody(req);
      if (!["leftovers", "posted"].includes(body?.category)) return sendJson(res, 400, { error: "Unknown category." });
      if (!Array.isArray(body?.ids)) return sendJson(res, 400, { error: "ids must be a list." });
      if (body.ids.length > 2000) return sendJson(res, 400, { error: "Too many items at once." });
      try {
        return sendJson(res, 200, await storageCleanup.clean({ category: body.category, ids: body.ids, actor: account }));
      } catch (error) {
        return sendJson(res, 503, { error: `Vercel Blob isn't responding right now (${error.message}). Check that the Blob store still exists and BLOB_READ_WRITE_TOKEN is still valid — a plan downgrade can revoke both.` });
      }
    }

    if (url.pathname === "/api/storage/usage" && req.method === "GET") {
      let usage;
      try {
        usage = await blobUsage();
      } catch (error) {
        return sendJson(res, 503, { error: `Vercel Blob isn't responding right now (${error.message}). Check that the Blob store still exists and BLOB_READ_WRITE_TOKEN is still valid — a plan downgrade can revoke both.` });
      }
      return sendJson(res, 200, {
        ...usage,
        plannerStorage: storageMode(),
        usedPercent: usage.limitBytes ? Math.min(100, Math.round(usage.usedBytes / usage.limitBytes * 100)) : 0
      });
    }

    if (url.pathname === "/api/instagram/refresh" && req.method === "POST") {
      const session = await readSession();
      if (!session.access_token) return sendJson(res, 401, {error:"Instagram is not connected yet."});
      const refreshed = await refreshLongLivedToken(session);
      return sendJson(res, 200, {ok:true, stored_at:refreshed.stored_at});
    }

    if (url.pathname === "/api/instagram/disconnect" && req.method === "POST") {
      if (account.role !== "Admin") return sendJson(res, 403, { error: "Only an Admin can disconnect Instagram." });
      await writeSession({ disabled: true, disconnected_at: new Date().toISOString() });
      return sendJson(res, 200, {ok:true});
    }

    if (url.pathname === "/auth/instagram") {
      if (!APP_ID || !APP_SECRET) return redirect(res, "/?meta=config");
      if (account.role !== "Admin") return redirect(res, "/?meta=error&message=Only%20an%20Admin%20can%20connect%20Instagram");
      const state = createOAuthState(account.id);
      const auth = new URL("https://www.instagram.com/oauth/authorize");
      auth.searchParams.set("client_id", APP_ID);
      auth.searchParams.set("redirect_uri", REDIRECT_URI);
      auth.searchParams.set("response_type", "code");
      auth.searchParams.set("scope", "instagram_business_basic");
      auth.searchParams.set("state", state);
      return redirect(res, auth.toString());
    }

    if (url.pathname === "/auth/canva") {
      if (!CANVA_CLIENT_ID || !CANVA_CLIENT_SECRET) return redirect(res, "/?canva=not-configured");
      const { state, challenge } = await createCanvaOAuthState(account.id);
      const auth = new URL("https://www.canva.com/api/oauth/authorize");
      auth.searchParams.set("client_id", CANVA_CLIENT_ID);
      auth.searchParams.set("redirect_uri", CANVA_REDIRECT_URI);
      auth.searchParams.set("response_type", "code");
      auth.searchParams.set("scope", "design:content:read design:meta:read");
      auth.searchParams.set("code_challenge", challenge);
      auth.searchParams.set("code_challenge_method", "s256");
      auth.searchParams.set("state", state);
      return redirect(res, auth.toString());
    }

    if (url.pathname === "/auth/canva/callback") {
      const code = url.searchParams.get("code");
      const oauthState = await parseCanvaOAuthState(url.searchParams.get("state"));
      const error = url.searchParams.get("error_description") || url.searchParams.get("error");
      if (error) return redirect(res, `/?canva=error&message=${encodeURIComponent(error)}`);
      if (!code || !oauthState || !account || oauthState.userId !== account.id) return redirect(res, "/?canva=error&message=Canva%20authorization%20expired");
      try {
        const form = new URLSearchParams({ code_verifier: oauthState.verifier, grant_type: "authorization_code", redirect_uri: CANVA_REDIRECT_URI, code });
        const session = await canvaTokenRequest(form);
        await writeCanvaSession(account.id, { ...session, token_received_at: Date.now(), stored_at: new Date().toISOString(), source: "oauth" });
        return redirect(res, "/?canva=connected");
      } catch (e) {
        return redirect(res, `/?canva=error&message=${encodeURIComponent(`Canva connection failed: ${e.message}`)}`);
      }
    }

    if (url.pathname === "/auth/instagram/callback") {
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      const error = url.searchParams.get("error_description") || url.searchParams.get("error");
      if (error) return redirect(res, `/?meta=error&message=${encodeURIComponent(error)}`);
      if (!code) return redirect(res, "/?meta=error&message=No%20authorization%20code%20returned");
      if (account.role !== "Admin" || !isValidOAuthState(state, account.id)) {
        console.error("Instagram OAuth callback rejected: invalid or expired state");
        return redirect(res, "/?meta=error&message=OAuth%20state%20did%20not%20match");
      }
      try {
        const session = await exchangeCodeForToken(code);
        await writeSession(session);
        console.log("Instagram OAuth callback completed and session was saved");
        return redirect(res, "/?meta=connected");
      } catch (e) {
        console.error("Instagram OAuth callback token exchange failed:", e.message);
        return redirect(res, `/?meta=error&message=${encodeURIComponent(`Instagram connection failed: ${e.message}`)}`);
      }
    }

    // Local-fallback uploads now live under DATA_DIR instead of publicDir
    // (see uploadsDir above), so they need their own route — the generic
    // static handler below only ever looks inside publicDir.
    if (url.pathname.startsWith("/uploads/") && req.method === "GET") {
      const filename = path.basename(decodeURIComponent(url.pathname.slice("/uploads/".length)));
      const file = path.join(uploadsDir, filename);
      if (!filename || !file.startsWith(uploadsDir + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        res.writeHead(404, {"Content-Type":"text/plain; charset=utf-8"});
        return res.end("Not found");
      }
      // Uploads are user content on the app's own origin: forbid sniffing and
      // sandbox anything that still manages to render as a document.
      res.writeHead(200, {"Content-Type":contentType(file), "X-Content-Type-Options":"nosniff", "Content-Security-Policy":"sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'"});
      return fs.createReadStream(file).pipe(res);
    }

    let requested = decodeURIComponent(url.pathname);
    if (requested === "/") requested = "/index.html";
    const safe = path.normalize(requested).replace(/^(\.\.(\/|\\|$))+/, "");
    const file = path.join(publicDir, safe);
    if (!file.startsWith(publicDir + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404, {"Content-Type":"text/plain; charset=utf-8"});
      return res.end("Not found");
    }
    res.writeHead(200, {"Content-Type":contentType(file)});
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    if (e?.clientSafe) return sendJson(res, e.status || 400, { error: e.message });
    console.error("Unhandled request error:", e?.stack || e);
    sendJson(res, 500, { error: "Something went wrong on the server. Please try again." });
  }
}

export default handleRequest;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const server = http.createServer(handleRequest);
  server.listen(PORT, async () => {
    await seedEnvironmentSession();
    console.log(`\nLoren Bullard Content Planner`);
    console.log(`Open: http://localhost:${PORT}`);
    console.log(APP_ID && APP_SECRET ? "Meta app credentials: configured" : "Meta app credentials: not configured yet");
    console.log(`Storage: ${storageMode()}`);
    console.log("");
  });
}
