#!/usr/bin/env node
// Restore (or inspect) an encrypted planner backup.
//
//   node --env-file=.env scripts/restore-backup.mjs --list                  # backups in R2
//   node --env-file=.env scripts/restore-backup.mjs --latest                # dry run: what is inside
//   node --env-file=.env scripts/restore-backup.mjs --key backups/<name>    # dry run for one backup
//   node --env-file=.env scripts/restore-backup.mjs --file ./backup.enc     # dry run for a local file
//   ... --apply     write every key back into the planner store (OVERWRITES current values)
//   ... --out x.json  also save the decrypted snapshot, including row-table dumps
//
// Needs the same database settings as the server plus the R2_* variables and
// BACKUP_ENCRYPTION_KEY. Only planner_store keys are restored by --apply;
// planner_* row-table dumps stay in the snapshot (use --out) for manual recovery.
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { decryptSnapshot, downloadBackup, listBackups, createR2Client, backupConfig } from "../lib/backup.mjs";

export function summarize(snapshot) {
  return {
    createdAt: snapshot.createdAt,
    storage: snapshot.storage,
    keys: Object.keys(snapshot.entries || {}).sort(),
    tables: Object.fromEntries(Object.entries(snapshot.tables || {}).map(([name, rows]) => [name, rows.length]))
  };
}

export async function restoreEntries(snapshot, write) {
  let count = 0;
  for (const [key, value] of Object.entries(snapshot.entries || {})) { await write(key, value); count++; }
  return count;
}

async function main(argv) {
  const flag = name => argv.includes(name);
  const value = name => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : ""; };
  const config = backupConfig();
  if (!config.configured) throw new Error(`Missing settings: ${config.missing.join(", ")}`);
  if (flag("--list")) {
    for (const item of await listBackups(await createR2Client(), config.bucket)) console.log(`${item.key}  ${item.size} bytes  ${item.lastModified?.toISOString?.() || ""}`);
    return;
  }
  let blob;
  if (value("--file")) blob = fs.readFileSync(value("--file"));
  else {
    let key = value("--key");
    if (!key && flag("--latest")) key = (await listBackups(await createR2Client(), config.bucket)).pop()?.key;
    if (!key) throw new Error("Pass --list, --latest, --key <backups/...> or --file <path>.");
    blob = await downloadBackup({ key });
  }
  const snapshot = decryptSnapshot(blob, process.env.BACKUP_ENCRYPTION_KEY);
  console.log(JSON.stringify(summarize(snapshot), null, 2));
  if (value("--out")) { fs.writeFileSync(value("--out"), JSON.stringify(snapshot, null, 2), { mode: 0o600 }); console.log(`Decrypted snapshot written to ${value("--out")} (contains secrets: delete it when done).`); }
  if (!flag("--apply")) { console.log("\nDry run only. Re-run with --apply to overwrite the current planner store with these values."); return; }
  const { writeStored } = await import("../lib/store.mjs");
  console.log(`Restored ${await restoreEntries(snapshot, writeStored)} keys.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exit(1); });
}
