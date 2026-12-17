# Loren Bullard Photography — Content Planner v2

A Planoly/Planable-style local content planner customized for **@lorenbullardphotography**.

## Version 2 features

- Instagram-style 3-column feed preview
- Drag-and-drop future posts
- Live Instagram connection status
- **Sync already-published Instagram content through Meta's Instagram API**
- Calendar view
- Content library
- Review / Feedback / Approved workflow
- Team feedback/comments on planned content
- Post format: Image / Reel / Carousel
- Caption, notes, and publish-date fields
- Published posts stay locked beneath future content
- Synced Instagram captions, timestamps, formats, thumbnails, and permalinks
- Server-side shared planner data, available to every browser using the same planner URL
- Individual named accounts for Loren and the social media manager
- Account sessions and passwords stored server-side; each account can update its name and role
- Meta access token is stored server-side instead of inside browser JavaScript
- Portable JSON backup export/import
- Optimistic concurrency protection so simultaneous edits do not silently overwrite each other
- Upload guardrails for large images
- Canva working-draft links, with optional server-side preview refresh

## Start the app

You need Node.js 18 or newer.

1. Unzip this folder.
2. Open Terminal.
3. Type `cd ` (include the space), then drag this folder into Terminal and press Return.
4. Run:

   node server.mjs

5. Open:

   http://localhost:8787

For local use, no packages are required unless you set `DATABASE_URL`. Vercel installs the listed dependency during deployment.

## Connect @lorenbullardphotography to Instagram

See `META_SETUP.md`.

The app uses **Instagram API with Instagram Login**, intended for Instagram Professional accounts (Business or Creator).

Once connected, press **Sync Instagram**. The app fetches published media and places it below future planned posts.

## Privacy / security

- Do not share your `.env` file.
- Do not commit `.data/instagram-session.json` to GitHub.
- The app secret and Instagram access token are never stored in browser localStorage.
- The Instagram connection, planner data, and user accounts are shared server-side. Browser storage is only a convenience cache; it does not store planner posts or Instagram credentials.
- To let you and your social media manager use it from separate computers, host this app on one reachable server and have both of you open that same URL. Running `localhost` on each computer creates two separate planners because each machine runs its own server/data folder.
- When the account store is empty, the app creates Loren (Photographer) and Brooke (Social Media Manager) automatically. The initial password for both accounts is `admin`; change it before sharing the hosted URL publicly.
- Both accounts see the same planner and Instagram connection when they use the same hosted URL.
- Existing deployments may use `PLANNER_PASSWORD` for the first Loren sign-in; after that, named accounts are used.
- For production hosting, use HTTPS and store `PLANNER_PASSWORD`, `INSTAGRAM_APP_SECRET`, and `INSTAGRAM_ACCESS_TOKEN` as private hosting environment variables.

## Publish the planner on Vercel

Vercel deploys the app from GitHub automatically. This repository includes the Vercel routing adapter in `api/index.mjs` and `vercel.json`.

For durable shared data, connect a Supabase Postgres database through Vercel's Marketplace. The integration supplies the database connection variables automatically. The app accepts `POSTGRES_URL`, `POSTGRES_URL_NON_POOLING`, or `DATABASE_URL`.

Also add these environment variables in the Vercel project:

- `INSTAGRAM_APP_ID`
- `INSTAGRAM_APP_SECRET`
- `INSTAGRAM_REDIRECT_URI` (your production HTTPS callback URL)
- `PLANNER_PASSWORD` (optional legacy first-account migration)
- `AUTH_SECRET` (required in production, 32+ random characters; the server refuses to start without it)
- `INITIAL_ADMIN_PASSWORD` (optional; password for first-run admin accounts, otherwise generated and logged once in production)

Set the Meta callback URL to:

`https://your-planner-domain.com/auth/instagram/callback`

The local JSON files remain available as a development fallback when `DATABASE_URL` is absent.

## Collaborative planner row storage (advanced)

By default the planner saves as one whole JSON document per change. An
additive, opt-in row-storage system exists behind feature flags: each
asset, idea, and the settings object save as independent database rows
instead, so two people editing different things never overwrite each
other and dragging the grid doesn't snap back. This section is for
whoever activates it in production — normal day-to-day use of the planner
needs none of this.

### Requirements

- **Direct Postgres.** Row storage requires a real Postgres connection —
  `DATABASE_URL`, `POSTGRES_URL_NON_POOLING`, or `POSTGRES_URL` (checked in
  that order). The Supabase REST/key-value path used for the legacy
  document is not supported for row storage; if only Supabase REST
  credentials are present, row storage stays inactive regardless of the
  feature flags below.
- **Vercel Blob**, for media uploads, is unrelated to row storage but
  already required for uploads to work at all — see "Publish the planner
  on Vercel" above.

### Feature flags

Two separate flags, both off by default:

- `PLANNER_ROW_STORAGE_ENABLED=true` — enables row-storage readiness checks.
- `PLANNER_ROW_WRITES_ENABLED=true` — turns on row-storage **writes**
  (every create/edit/delete/reorder/undo endpoint). Row-backed reads and the
  change feed activate only when both flags are on, so a legacy fallback write
  can never be followed by a stale row-backed page load.

Neither flag is trusted at face value: every request re-checks that a
migration has actually run and passed its parity review (next section).
Turning a flag on before that has happened does nothing except leave the
legacy whole-document save path exactly as it was.

### Shadow migration and parity review

Row storage starts empty. Before either flag can do anything, an Admin
must run a one-way copy of the existing planner into the new tables and
have its output reviewed:

1. Sign in as an Admin and call `POST /api/admin/planner-row-migration`
   with `{ "mode": "shadow" }`. This copies every current asset, idea,
   the settings object, and existing activity history into the row
   tables, and reports a parity comparison — it never changes what the
   app actually reads or writes.
2. Read the returned `parity` report. `ok: true` with an empty
   `mismatches` array means every asset ID, field, order position,
   idea, and setting matches exactly. Any mismatch blocks activation —
   re-run the migration (it's safe to repeat; a matching source checksum
   is a no-op) or investigate the specific mismatched IDs/fields before
   proceeding.
3. Only a human reviewing that report and deciding it's clean should
   proceed to flip a flag. Nothing does this automatically.

### Activation order

1. Confirm direct Postgres is configured (above).
2. Run the shadow migration and get a clean parity report (above).
3. Set `PLANNER_ROW_STORAGE_ENABLED=true` and redeploy. Verify in a
   preview/production session that every existing asset, idea, setting,
   and the grid order all appear correctly — this stage only enables
   reads, so there is nothing to roll back if something looks wrong
   (just leave writes off and investigate).
4. Only after that read-side check is accepted, set
   `PLANNER_ROW_WRITES_ENABLED=true` and redeploy. From this point,
   ordinary saves route through the narrow per-row endpoints; the
   whole-document `PUT /api/planner` is rejected for normal use and only
   accepts an explicit, authenticated Admin import
   (`{ "adminImport": true }` in the request body).

### Forward-fix recovery

Once row writes are active, row storage is the source of truth going
forward — there is deliberately no "copy rows back into the shared
document" rollback, because that would recreate the exact
whole-document-overwrite problem this system replaces. If something goes
wrong after activation, fix it forward (correct the affected row(s)
directly) rather than reverting to the legacy document. The legacy
document and the pre-migration backup are retained, so nothing is
destroyed by activation — they simply stop being written to once writes
are enabled.

### Release diagnostics and retiring the legacy fallback

Every row-storage request (asset/idea/settings create/patch/delete,
reorder, undo, and the change-feed poll) logs one line to stdout after
activation:

```json
{"plannerDiagnostic":{"operation":"asset.patch","durationMs":12,"outcome":"ok","flags":{"rowStorageEnabled":true,"rowWritesEnabled":true}}}
```

This is deliberately narrow — only the operation name, how long it took,
its outcome (`"ok"`, a specific error/conflict code, or `"exception"`),
and the current flag state. It never includes captions, media URLs,
request bodies, cookies, or passwords, so it's safe to leave on and to
ship to whatever log aggregation this deployment already uses.

Use this to decide when it's safe to remove the legacy whole-document
read fallback and any leftover presence storage keys: after activation,
once **seven days** have passed with no parity mismatch, no
whole-planner conflict, and no persistence 500 in these logs, the legacy
normal-read fallback path in `server.mjs`/`lib/store.mjs` can be removed.
This is a manual judgment call for whoever is running the deployment at
the time, informed by these logs — it isn't something that happens on
its own. Keep the exported pre-migration backup and the migration record
in `planner_migrations` regardless of when (or whether) that cleanup
happens.

## Connect Canva working drafts

The planner supports adding a Canva design link without exporting or uploading a file. Click **Add Canva draft**, paste the design link, and use **Open in Canva** from the post editor. The link is shared with the whole planner team.

For automatic image previews, create a Canva Connect integration in the Canva Developer Portal and add these private environment variables to the server:

- `CANVA_CLIENT_ID`
- `CANVA_CLIENT_SECRET`
- `CANVA_REDIRECT_URI` (for example, `https://your-planner-domain.com/auth/canva/callback`)

The Canva integration must allow `design:content:read` and `design:meta:read`. Then open Planner settings and choose **Connect Canva**. The planner can browse designs and generate a fresh JPG preview; the original Canva file remains the working source.

Each signed-in planner user authorizes Canva separately. The planner stores each user's access and refresh tokens server-side under that user's account, refreshes access tokens when needed, and uses the signed-in user’s Canva connection for preview exports.

## Publish the planner at your domain

The included `render.yaml` is retained as an alternative for a traditional Node host with persistent storage. It is not needed for Vercel.

Do not use GitHub Pages for this app: it cannot run the server, protect the page with the password gate, or keep the Instagram token private.

## Asset performance (Vercel Blob limits)

Vercel Blob's Hobby plan caps data transfer (10 GB/month) and advanced operations (2,000/month), and blocks the whole store when either is exceeded. To stay under them:

- Every upload also stores a ~640 px JPEG thumbnail at `planner/thumbs/<uuid>.jpg` (same store, same UUID). Grid, library, calendar, approvals and task tiles (except Canva exports, which have none) load the thumbnail lazily and fall back to the original, then to the "Image unavailable" placeholder. The editor and crop view still use the original.
- Only the visible view renders its media, and unchanged grid tiles are reused, so polling and tile selection do not re-request images.
- The storage-usage total is persisted in `planner_store` (key `blob-usage`) and recounted at most every 10 minutes; Settings-only fetches (usage, Canva status, team) run only on the Settings view.
- Proxied Instagram images are cached by the browser for a day.

Existing uploads need thumbnails created once (requires an unblocked store and `BLOB_READ_WRITE_TOKEN` in `.env`):

```bash
npm run backfill:thumbs               # dry run: how many images lack a thumbnail
npm run backfill:thumbs -- --apply    # create them
```

Check the Vercel dashboard (Storage -> Blob) 3 and 7 days after deploying: if projected monthly transfer is under 5 GB and advanced operations under 1,000, stay on Blob. Otherwise see `docs/superpowers/plans/2026-11-21-migrate-assets-to-r2.md`.

### Free up space (Settings)

Settings has a **Free up space** card that lists pictures you can delete to make room. Any signed-in member can use it. It shows two groups:

- **Leftover files**: pictures that were uploaded but are not used anywhere in the planner. A file must be at least 7 days old to be listed, so a picture still being placed is never offered.
- **Already posted**: pictures from posts that are already published. Clearing them removes the pictures from those posts; captions and dates stay.

Pictures belonging to anything deleted in the last 30 days are held back, so Undo from Activity keeps working. A post's carousel and cover images count as part of that post. Deleting is permanent and asks for confirmation first. The server re-checks every picked item at delete time and refuses anything that has become in use since the screen loaded. The scan is cached for 10 minutes.

A heads-up banner appears at the top of the planner when storage is 70% full (calm message) and again at 90% (firm message). Dismissing it hides it in that browser until the level changes. Warnings about Vercel's transfer limits are not included: they need a read-only Vercel token.

`npm run audit:blobs` is the command-line version of the same check (read-only unless `--delete` and `--backup` are given).

## Optional future additions

- Granular team permissions and invitations
- Real-time commenting
- File upload storage in the cloud
- Meta content publishing/scheduling
- Scheduled Reel publishing
- Instagram insights
- Notifications when a post needs approval
- Automatic Canva asset preview refresh (implemented; requires Canva Connect credentials)

## Current product boundaries

This is a strong planning and review workspace, but it is not yet a full publishing platform. Before relying on it as the system of record for a larger team, add durable cloud asset storage, granular user permissions, direct Meta publishing, timezone-aware scheduling, notifications, and platform analytics. The JSON backup in the top bar is the recommended safety net for the current local-file storage model.


## Off-site backups

Every night (09:00 UTC, set in `vercel.json`) the server writes an encrypted snapshot of the planner database to a private Cloudflare R2 bucket and keeps the newest 30. A snapshot holds every `planner_store` row (planner data, team accounts, Instagram/Canva tokens) and, if row storage is on, the `planner_*` tables. It is gzipped and encrypted with AES-256-GCM before upload. Photos and videos are not included.

### One-time setup

1. In Cloudflare: **R2 → Create bucket** (keep it private, e.g. `planner-backups`). Then **R2 → Manage API tokens → Create API token** with *Object Read & Write* on that bucket. Note the account ID, access key ID and secret.
2. Generate two random values: `openssl rand -hex 32` for `BACKUP_ENCRYPTION_KEY` and another for `CRON_SECRET`.
3. In Vercel (Production) add `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BACKUP_BUCKET`, `BACKUP_ENCRYPTION_KEY`, `CRON_SECRET`, then redeploy.
4. **Save `BACKUP_ENCRYPTION_KEY` somewhere other than Vercel** (password manager). Without it no backup can be read.
5. Settings → *Off-site backup* (Admins) shows the last backup; press **Back up now** to test.

### Restoring

```bash
npm run restore:backup -- --list                 # backups in the bucket
npm run restore:backup -- --latest               # dry run: shows what is inside
npm run restore:backup -- --latest --apply       # OVERWRITES planner_store with the snapshot
npm run restore:backup -- --latest --out snap.json   # save the decrypted snapshot (contains secrets)
```

Run it with the `.env` of the database you want to restore into. `--apply` restores `planner_store` keys only; row-table dumps are in the `--out` file for manual recovery.
