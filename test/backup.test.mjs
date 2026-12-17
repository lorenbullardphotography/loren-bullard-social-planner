import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setupIsolatedDataDir } from "./fixtures/isolated-data-dir.mjs";

setupIsolatedDataDir();
const backup = await import("../lib/backup.mjs");
const restore = await import("../scripts/restore-backup.mjs");
const { handleRequest } = await import("../server.mjs");

const SECRET = "k".repeat(40);
const ENV = { R2_ACCOUNT_ID: "acct", R2_ACCESS_KEY_ID: "id", R2_SECRET_ACCESS_KEY: "secret", R2_BACKUP_BUCKET: "bucket", BACKUP_ENCRYPTION_KEY: SECRET };

// Minimal in-memory stand-in for the S3 client: dispatches on the command class name.
function fakeS3() {
  const objects = new Map();
  return {
    objects,
    async send(command) {
      const input = command.input;
      switch (command.constructor.name) {
        case "PutObjectCommand": objects.set(input.Key, Buffer.from(input.Body)); return {};
        case "ListObjectsV2Command": return { Contents: [...objects.entries()].filter(([k]) => k.startsWith(input.Prefix)).map(([Key, body]) => ({ Key, Size: body.length, LastModified: new Date() })), IsTruncated: false };
        case "DeleteObjectsCommand": for (const { Key } of input.Delete.Objects) objects.delete(Key); return {};
        case "GetObjectCommand": return { Body: { transformToByteArray: async () => new Uint8Array(objects.get(input.Key)) } };
        default: throw new Error(`unexpected ${command.constructor.name}`);
      }
    }
  };
}
const entries = () => ({ "planner-users": [{ name: "Loren", passwordHash: "scrypt$salt$hash" }], "planner-data": { posts: [{ id: "a", caption: "hello" }] } });

test("backupConfig reports exactly what is missing and rejects a short key", () => {
  assert.equal(backup.backupConfig(ENV).configured, true);
  assert.deepEqual(backup.backupConfig({}).missing.sort(), ["BACKUP_ENCRYPTION_KEY", "R2_ACCESS_KEY_ID", "R2_ACCOUNT_ID", "R2_BACKUP_BUCKET", "R2_SECRET_ACCESS_KEY"]);
  assert.equal(backup.backupConfig({ ...ENV, BACKUP_ENCRYPTION_KEY: "short" }).configured, false);
});

test("snapshots round-trip, are encrypted at rest, and fail loudly with the wrong key", async () => {
  const snap = await backup.buildSnapshot({ secret: SECRET, readEntries: async () => entries(), readTables: async () => ({}) });
  assert.doesNotMatch(snap.bytes.toString("latin1"), /Loren|scrypt|planner-users|hello/);
  const restored = backup.decryptSnapshot(snap.bytes, SECRET);
  assert.deepEqual(restored.entries, entries());
  assert.throws(() => backup.decryptSnapshot(snap.bytes, "x".repeat(40)), /wrong BACKUP_ENCRYPTION_KEY/);
  const tampered = Buffer.from(snap.bytes); tampered[tampered.length - 1] ^= 1;
  assert.throws(() => backup.decryptSnapshot(tampered, SECRET), /damaged|wrong/);
  assert.throws(() => backup.decryptSnapshot(Buffer.from("not a backup"), SECRET), /Not a planner backup/);
});

test("runBackup uploads one encrypted object and prunes to the newest N", async () => {
  const s3 = fakeS3();
  const env = { ...ENV, BACKUP_KEEP: "3" };
  for (let day = 1; day <= 5; day++) {
    await backup.runBackup({ env, client: s3, now: new Date(Date.UTC(2026, 11, day, 9)), readEntries: async () => entries(), readTables: async () => ({}) });
  }
  const names = [...s3.objects.keys()].sort();
  assert.equal(names.length, 3);
  assert.match(names[0], /2026-12-03/);
  assert.match(names[2], /2026-12-05/);
  const latest = await backup.downloadBackup({ env, client: s3, key: names[2] });
  assert.deepEqual(backup.decryptSnapshot(latest, SECRET).entries, entries());
});

test("runBackup refuses to run unconfigured and never uploads plaintext", async () => {
  const s3 = fakeS3();
  await assert.rejects(() => backup.runBackup({ env: {}, client: s3 }), error => error.code === "BACKUP_NOT_CONFIGURED");
  assert.equal(s3.objects.size, 0);
});

test("restore dry-run summarizes; restoreEntries writes every key", async () => {
  const snap = backup.decryptSnapshot((await backup.buildSnapshot({ secret: SECRET, readEntries: async () => entries(), readTables: async () => ({ planner_assets: [{ id: 1 }] }) })).bytes, SECRET);
  assert.deepEqual(restore.summarize(snap).keys, ["planner-data", "planner-users"]);
  assert.deepEqual(restore.summarize(snap).tables, { planner_assets: 1 });
  const written = {};
  assert.equal(await restore.restoreEntries(snap, async (k, v) => { written[k] = v; }), 2);
  assert.deepEqual(written, entries());
});

function call({ method = "GET", url, headers = {}, body = null }) {
  const req = new EventEmitter();
  req.method = method; req.url = url; req.headers = { host: "localhost:8787", ...headers };
  const res = { statusCode: 200, headers: {}, body: "", writeHead(s, h = {}) { this.statusCode = s; this.headers = { ...this.headers, ...h }; }, setHeader(n, v) { this.headers[n.toLowerCase()] = v; }, end(c = "") { this.body += c; } };
  process.nextTick(() => { if (body !== null) req.emit("data", JSON.stringify(body)); req.emit("end"); });
  return handleRequest(req, res).then(() => res);
}

test("cron route is closed without CRON_SECRET and without the right bearer token", async () => {
  delete process.env.CRON_SECRET;
  assert.equal((await call({ url: "/api/cron/backup" })).statusCode, 503);
  process.env.CRON_SECRET = "cron-secret-value";
  assert.equal((await call({ url: "/api/cron/backup" })).statusCode, 401);
  assert.equal((await call({ url: "/api/cron/backup", headers: { authorization: "Bearer wrong-secret-valu" } })).statusCode, 401);
  // Correct token but no R2 settings: a clear "not set up" answer, not a crash.
  const ok = await call({ url: "/api/cron/backup", headers: { authorization: "Bearer cron-secret-value" } });
  assert.equal(ok.statusCode, 503);
  assert.match(ok.body, /Backups aren't set up/);
  delete process.env.CRON_SECRET;
});

test("admin backup status requires an Admin session", async () => {
  assert.equal((await call({ url: "/api/admin/backup" })).statusCode, 401);
  const login = await call({ method: "POST", url: "/auth/login", body: { login: "Loren", password: "admin" } });
  const cookie = login.headers["set-cookie"].split(";")[0];
  const status = await call({ url: "/api/admin/backup", headers: { cookie } });
  assert.equal(status.statusCode, 200);
  assert.equal(JSON.parse(status.body).configured, false);
});
