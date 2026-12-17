// Encrypted off-site backups of the planner database to Cloudflare R2.
//
// A snapshot is every row of planner_store (planner data, team accounts,
// Instagram/Canva tokens, ...) plus, when row storage is in use, the raw rows
// of the planner_* tables. It is gzipped, then encrypted with AES-256-GCM
// using BACKUP_ENCRYPTION_KEY before it leaves the server, so the bucket
// never holds readable password hashes or tokens. Losing that key makes
// every backup unreadable: store it somewhere other than Vercel too.
import crypto from "node:crypto";
import zlib from "node:zlib";
import { getDatabaseClient, hasDirectDatabase, readAllStored, storageMode } from "./store.mjs";

const MAGIC = Buffer.from("LBBK1");
const BACKUP_PREFIX = "backups/";
const ROW_TABLES = ["planner_assets", "planner_ideas", "planner_settings", "planner_activity", "planner_changes", "planner_migrations"];
const DEFAULT_KEEP = 30;

export function backupConfig(env = process.env) {
  const missing = ["R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BACKUP_BUCKET", "BACKUP_ENCRYPTION_KEY"].filter(name => !env[name]);
  const secret = String(env.BACKUP_ENCRYPTION_KEY || "");
  if (secret && secret.length < 32) missing.push("BACKUP_ENCRYPTION_KEY (must be 32+ characters)");
  const keep = Math.max(1, Number(env.BACKUP_KEEP) || DEFAULT_KEEP);
  return { configured: missing.length === 0, missing, keep, bucket: env.R2_BACKUP_BUCKET || "" };
}

export function encryptSnapshot(plain, secret) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(secret, salt, 32);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([MAGIC, salt, iv, cipher.getAuthTag(), body]);
}

export function decryptSnapshot(blob, secret) {
  const data = Buffer.from(blob);
  if (data.length < MAGIC.length + 44 || !data.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("Not a planner backup file.");
  let offset = MAGIC.length;
  const salt = data.subarray(offset, offset += 16);
  const iv = data.subarray(offset, offset += 12);
  const tag = data.subarray(offset, offset += 16);
  const decipher = crypto.createDecipheriv("aes-256-gcm", crypto.scryptSync(secret, salt, 32), iv);
  decipher.setAuthTag(tag);
  try {
    return JSON.parse(zlib.gunzipSync(Buffer.concat([decipher.update(data.subarray(offset)), decipher.final()])).toString("utf8"));
  } catch {
    throw new Error("Could not decrypt this backup: wrong BACKUP_ENCRYPTION_KEY, or the file is damaged.");
  }
}

async function readRowTables() {
  if (!hasDirectDatabase()) return {};
  const sql = await getDatabaseClient();
  const tables = {};
  for (const name of ROW_TABLES) {
    const [{ exists }] = await sql`SELECT to_regclass(${`public.${name}`}) IS NOT NULL AS exists`;
    if (exists) tables[name] = await sql`SELECT * FROM ${sql(name)}`;
  }
  return tables;
}

export async function buildSnapshot({ secret, now = new Date(), readEntries = readAllStored, readTables = readRowTables } = {}) {
  const entries = await readEntries();
  const tables = await readTables();
  const snapshot = { format: 1, createdAt: now.toISOString(), storage: storageMode(), entries, tables };
  const bytes = encryptSnapshot(zlib.gzipSync(Buffer.from(JSON.stringify(snapshot))), secret);
  return {
    bytes,
    name: `${BACKUP_PREFIX}planner-${now.toISOString().replace(/[:.]/g, "-")}.json.gz.enc`,
    counts: { keys: Object.keys(entries).length, tables: Object.keys(tables).length }
  };
}

let sdkPromise;
function loadSdk() { return (sdkPromise ||= import("@aws-sdk/client-s3")); }

export async function createR2Client(env = process.env) {
  const { S3Client } = await loadSdk();
  return new S3Client({
    region: "auto",
    endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY }
  });
}

export async function listBackups(client, bucket) {
  const { ListObjectsV2Command } = await loadSdk();
  const items = [];
  let token;
  do {
    const page = await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: BACKUP_PREFIX, ContinuationToken: token }));
    for (const item of page.Contents || []) items.push({ key: item.Key, size: item.Size, lastModified: item.LastModified });
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  return items.sort((a, b) => a.key.localeCompare(b.key));
}

// Keeps the newest `keep` snapshots (names sort chronologically) and deletes
// the rest. Never deletes the object that was just written.
export async function pruneBackups(client, bucket, keep, justWritten) {
  const { DeleteObjectsCommand } = await loadSdk();
  const all = await listBackups(client, bucket);
  const doomed = all.slice(0, Math.max(0, all.length - keep)).filter(item => item.key !== justWritten);
  if (doomed.length) await client.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: doomed.map(item => ({ Key: item.key })) } }));
  return doomed.length;
}

export async function runBackup({ env = process.env, client, now = new Date(), readEntries, readTables } = {}) {
  const config = backupConfig(env);
  if (!config.configured) {
    const error = new Error(`Backups aren't set up yet. Missing: ${config.missing.join(", ")}.`);
    error.code = "BACKUP_NOT_CONFIGURED";
    throw error;
  }
  const { PutObjectCommand } = await loadSdk();
  const s3 = client || await createR2Client(env);
  const snapshot = await buildSnapshot({ secret: env.BACKUP_ENCRYPTION_KEY, now, readEntries, readTables });
  await s3.send(new PutObjectCommand({ Bucket: config.bucket, Key: snapshot.name, Body: snapshot.bytes, ContentType: "application/octet-stream" }));
  const pruned = await pruneBackups(s3, config.bucket, config.keep, snapshot.name);
  return { name: snapshot.name, size: snapshot.bytes.length, ...snapshot.counts, pruned, createdAt: now.toISOString() };
}

export async function downloadBackup({ env = process.env, client, key }) {
  const { GetObjectCommand } = await loadSdk();
  const s3 = client || await createR2Client(env);
  const result = await s3.send(new GetObjectCommand({ Bucket: env.R2_BACKUP_BUCKET, Key: key }));
  return Buffer.from(await result.Body.transformToByteArray());
}
