# Storage Cleanup Screen and Heads-Up Banner Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let anyone on the team free Vercel Blob space from Settings (grouped as "Leftover files" and "Already posted"), get a plain "heads up" banner as storage fills, and stop leftovers piling up.

**Architecture:** A pure classifier (`lib/storage-cleanup.mjs`) sorts blobs into groups from three reference sets. A dependency-injected service (`lib/storage-cleanup-service.mjs`) scans (cached 10 minutes) and deletes (always re-scans, refuses anything now in use). `server.mjs` wires real storage and exposes `GET/POST /api/storage/cleanup`. `public/app.js` renders a Settings card and a banner from two small pure functions.

**Tech Stack:** Node 24 ESM, `node --test test/*.test.mjs` (a directory argument fails on Node 24), `@vercel/blob` (`list`, `del`), Postgres row storage via `lib/planner-repository.mjs`, classic-script `public/app.js` tested through `vm` slices (see `test/view-scoped-render.test.mjs`).

**Spec:** `docs/superpowers/specs/2026-12-17-storage-cleanup-design.md`

## Global Constraints

- Banner text and card copy never say "Blob", "orphaned" or "Vercel"; use "storage", "space", "leftover files", "already posted".
- Banner levels: calm at 70% of the cap, firm at 90%; constants `STORAGE_BANNER_CALM = 0.7`, `STORAGE_BANNER_FIRM = 0.9`.
- Leftover rule: file under `planner/`, not in use, uploaded at least 7 days ago. Files from items deleted within the last 30 days are held back (Undo must keep working).
- At most one Blob `list()` per 10 minutes for scanning; no new secrets or env vars.
- Deletion is permanent; the confirm text says "This permanently deletes N files. This cannot be undone."
- Any signed-in team member may use the endpoints (401 otherwise), same as deleting assets today.
- The browser never sends a free-form path: it sends group ids from the last scan, and the server re-validates them.
- `public/app.js` is a classic script and cannot import `lib/`; thumbnail naming follows `thumbKeyFor` in `lib/thumbnail-urls.mjs` (`planner/<uuid>.<ext>` → `planner/thumbs/<uuid>.jpg`).

## Review Focus

1. A file used only by a published (Instagram-synced) post's `coverImage` or `images[]` must be offered under "Already posted", never "Leftover files" (Task 1).
2. An item deleted 2 days ago and then undone: its files must still exist; a file only referenced by something deleted 31 days ago is offered (Tasks 1 and 3).
3. More than one page of blobs (Blob `list()` returns a cursor): the scan must read every page (Task 2).
4. An id in the delete request that became in use after the scan must be refused, not deleted; a double click (files already gone) reports 0 deleted without an error (Task 2).
5. Storage not connected, or usage unavailable: endpoint answers `configured: false`, the card says storage isn't connected, and the banner shows nothing (Tasks 2, 4, 5).

---

### Task 1: Classifier (`lib/storage-cleanup.mjs`)

**Files:**
- Create: `lib/storage-cleanup.mjs`
- Modify: `scripts/audit-orphaned-blobs.mjs` (re-export `extractBlobPathnames`, `findOrphans` from the lib instead of defining them)
- Test: `test/storage-cleanup.test.mjs` (existing `test/audit-orphaned-blobs.test.mjs` must still pass unchanged)

**Interfaces:**
- Produces: `extractBlobPathnames(doc: unknown): Set<string>`, `findOrphans(blobs, referenced: Set<string>)` (moved, unchanged behavior), and
  `classifyStorage({ blobs, liveRefs, postedRefs, heldRefs, now, minAgeDays = 7 }): { leftovers: Category, posted: Category, heldBackCount: number }`
  where `Blob = { pathname, size, url, uploadedAt }`, `Group = { id: string, files: {pathname,size,url}[], bytes: number, previewUrl: string, uploadedAt: string }`, `Category = { groups: Group[], fileCount: number, bytes: number }`. `now` is epoch milliseconds. A group is an original plus its thumbnail (id = the original's pathname); a thumbnail with no original is its own group (id = its pathname). `previewUrl` is the thumbnail's url when one exists, else the original's.

- [ ] **Step 1: Write failing tests in `test/storage-cleanup.test.mjs`.** Cases (build blobs with a helper taking pathname, size, daysOld): referenced in `liveRefs` kept (not in any category); original + thumb unreferenced and 30 days old → one leftover group of two files with `bytes` summed and `previewUrl` = thumb url; thumb whose original is in `liveRefs` kept; file only in `postedRefs` → `posted` group, even when it also has a thumb (Review Focus 1); file in `heldRefs` kept; file in both `liveRefs` and `postedRefs` kept; unreferenced file 3 days old counted in `heldBackCount`, not offered; `planner/thumbs/x.jpg` with no original and no reference → its own leftover group; blobs outside `planner/` ignored; category totals `fileCount`/`bytes` correct.
- [ ] **Step 2: Run** `node --test test/storage-cleanup.test.mjs` — expect FAIL (module not found).
- [ ] **Step 3: Implement** `lib/storage-cleanup.mjs` per the interface. Reference lookup uses `thumbKeyFor` so a thumbnail inherits its original's classification; precedence is live/held (kept) > posted > leftover/held-back by age.
- [ ] **Step 4: Move** `extractBlobPathnames` and `findOrphans` from `scripts/audit-orphaned-blobs.mjs` into the lib and re-export them from the script; keep the script's CLI and `selectForDeletion`/`backupPathFor` there.
- [ ] **Step 5: Run** `node --test test/*.test.mjs` — expect all pass (including the audit tests).
- [ ] **Step 6: Commit** `git add lib/storage-cleanup.mjs scripts/audit-orphaned-blobs.mjs test/storage-cleanup.test.mjs && git commit -m "Add shared storage classifier"`.

### Task 2: Cleanup service (`lib/storage-cleanup-service.mjs`)

**Files:**
- Create: `lib/storage-cleanup-service.mjs`
- Test: `test/storage-cleanup-service.test.mjs`

**Interfaces:**
- Consumes: `classifyStorage`, `Category`, `Group` from Task 1.
- Produces: `createStorageCleanup(deps)` returning `{ scan({ force }): Promise<ScanResult>, clean({ category, ids, actor }): Promise<CleanResult> }` where
  - `deps = { listBlobs(): Promise<Blob[]> (reads every page), deleteBlobs(urls: string[]): Promise<void>, readReferences(): Promise<{ liveRefs, postedRefs, heldRefs }>, clearPostedPictures(pathnames: Set<string>, actor): Promise<number>, now(): number, onChanged(): void, configured(): boolean, cacheMs = 600000 }`
  - `ScanResult = { configured: boolean, leftovers: Category, posted: Category, heldBackCount: number, scannedAt: string }` (when not configured: both categories empty, `configured: false`, no list call)
  - `CleanResult = { deleted: number, freedBytes: number, failed: string[] }` (`failed` holds ids refused or errored). `category` is `"leftovers"` or `"posted"`; any other value throws `Error("Unknown category")`.

- [ ] **Step 1: Write failing tests** (fake deps with call counters): two `scan()` calls within `cacheMs` → `listBlobs` called once, `force: true` → again; not configured → `configured:false` and `listBlobs` never called (Review Focus 5); `clean` re-scans fresh and deletes only ids present in the current category, listing the rest in `failed` (Review Focus 4: an id that moved to in-use after the first scan is refused and `deleteBlobs` is not called with its urls); second identical `clean` after files are gone → `deleted: 0`, `failed: []`, no throw; deleting in batches of 100 urls; `deleteBlobs` rejecting for one batch puts that batch's ids in `failed` and continues; `category: "posted"` calls `clearPostedPictures` with the pathnames of the deleted files (originals and thumbs) and `onChanged` is called once after any deletion; unknown category throws; `listBlobs` fake returning two pages is handled inside the dep, so a separate test of the real dep lives in Task 3.
- [ ] **Step 2: Run** `node --test test/storage-cleanup-service.test.mjs` — expect FAIL.
- [ ] **Step 3: Implement** `createStorageCleanup`. Cache the last `ScanResult` with its timestamp; `clean` always calls the uncached scan, then intersects ids; `freedBytes` sums the deleted groups' `bytes`.
- [ ] **Step 4: Run** `node --test test/*.test.mjs` — expect all pass.
- [ ] **Step 5: Commit** `git add lib/storage-cleanup-service.mjs test/storage-cleanup-service.test.mjs && git commit -m "Add storage cleanup service"`.

### Task 3: Real wiring, routes and the delete-leak fix

**Files:**
- Modify: `lib/planner-repository.mjs` (add `listRecentlyDeleted({ days }): Promise<{ assets: object[], ideas: object[] }>` returning each deleted row's `data` where `deleted_at >= NOW() - days` for `planner_assets` and `planner_ideas`; add it to the returned repository object near `listActiveAssets`), `server.mjs`
- Test: `test/planner-repository.test.mjs` (follow its existing fake/real-SQL style), `test/storage-cleanup-api.test.mjs`, `test/post-blob-urls.test.mjs`

**Interfaces:**
- Consumes: `createStorageCleanup`, `extractBlobPathnames`.
- Produces in `server.mjs`: `export function postBlobUrls(post): string[]` (every blob URL in `image`, `images[]`, `coverImage`, deduplicated, excluding non-Blob URLs); routes `GET /api/storage/cleanup` → `ScanResult`, `POST /api/storage/cleanup` with `{ category, ids }` → `CleanResult`; both answer 401 `{ error: "Please sign in to the planner." }` without a session, and POST answers 400 for an unknown category or non-array `ids`.

- [ ] **Step 1: Write failing tests.** `postBlobUrls`: image + 2 carousel images + cover returns 4 urls; ignores `/api/instagram/image/…` and Canva urls; dedupes. Repository: `listRecentlyDeleted({days:30})` returns a row deleted yesterday and not one deleted 31 days ago or an active row. API (isolated data dir, mock req/res as in `test/health-storage.test.mjs`): GET without auth → 401; with auth and no `BLOB_READ_WRITE_TOKEN` → 200 `configured:false`; POST with `category:"bogus"` → 400. A test of the real `listBlobs` dep with a fake client returning two pages (`hasMore`/`cursor`) returns all blobs (Review Focus 3).
- [ ] **Step 2: Run** the three files — expect FAIL.
- [ ] **Step 3: Implement** `postBlobUrls` and switch the old whole-save delete path (the `previousUrls`/`nextUrls` block in the `PUT /api/planner` handler) to use it, so `images[]` and `coverImage` are removed along with `image`.
- [ ] **Step 4: Implement the real deps in `server.mjs`:** `listBlobs` pages through `client.list({ prefix: "planner/", cursor })`; `deleteBlobs` calls `client.del(urls)`; `readReferences` builds `liveRefs` from `extractBlobPathnames` over (row-storage snapshot posts that are not `status: "posted"`, scratch, settings, team) — or, when row storage is off, the legacy planner's non-posted posts, scratch, settings, team — `postedRefs` from the legacy document's `status: "posted"` posts, and `heldRefs` from `repository.listRecentlyDeleted({ days: 30 })`; `clearPostedPictures` loads the legacy planner with `readPlanner()`, empties `image`, `images` and `coverImage` for posts whose urls match the deleted pathnames, adds an activity entry "removed stored pictures from N posted posts", and saves with `writePlanner(next, { incrementVersion: true })`; `onChanged` calls `blobUsageTracker.invalidate()`. Register the two routes beside `/api/storage/usage`.
- [ ] **Step 5: Run** `node --test test/*.test.mjs` — expect all pass.
- [ ] **Step 6: Commit** `git add lib/planner-repository.mjs server.mjs test && git commit -m "Wire storage cleanup routes and delete all post images"`.

### Task 4: Banner state and display

**Files:**
- Modify: `public/app.js`, `public/index.html` (add `<div id="storageBanner" class="storage-banner hidden" role="status"></div>` directly above `<main>`), `public/styles.css` (or the stylesheet that holds `.storage-meter`; calm and firm variants)
- Test: `test/storage-banner.test.mjs` (load the function by slicing `public/app.js` into a `vm` context, as `test/view-scoped-render.test.mjs` does)

**Interfaces:**
- Produces in `public/app.js`: constants `STORAGE_BANNER_CALM = 0.7`, `STORAGE_BANNER_FIRM = 0.9`; `storageBannerState(usage, dismissedLevel): { level: "calm" | "firm" | null, text: string }` where `usage = { configured, usedBytes, limitBytes }`; text is `Heads up: 720 MB of 1 GB used.` for calm and `Almost full: 940 MB of 1 GB used. Free up space so uploads keep working.` for firm (use `formatBytes`); `level: null`, `text: ""` when below 70%, not configured, `limitBytes` is 0 or missing, or `dismissedLevel` equals the current level. A firm level is never hidden by a calm dismissal.

- [ ] **Step 1: Write failing tests:** 69% → null; 70% → calm with the exact text; 90% → firm with the exact text; `dismissedLevel: "calm"` hides calm but not firm; `configured:false` and `limitBytes:0` → null (Review Focus 5); the text never contains "Blob" or "orphan".
- [ ] **Step 2: Run** `node --test test/storage-banner.test.mjs` — expect FAIL.
- [ ] **Step 3: Implement** `storageBannerState`, plus `refreshStorageBanner()` that reuses the existing `/api/storage/usage` result (use `storageUsagePromise` where it exists; do not add a second request path), reads/writes the dismissed level in `localStorage` key `storage-banner-dismissed` inside try/catch, renders the banner with a "Free up space" link (switches to Settings and scrolls to `#cleanupCard`) and a dismiss "×" button. Call it once at startup and after a cleanup finishes.
- [ ] **Step 4: Run** `node --test test/*.test.mjs` — expect all pass.
- [ ] **Step 5: Commit** `git add public test/storage-banner.test.mjs && git commit -m "Add storage heads-up banner"`.

### Task 5: "Free up space" card in Settings

**Files:**
- Modify: `public/index.html` (new `<section id="cleanupCard" class="settings-card">` after the "Space available" card), `public/app.js`, stylesheet
- Test: `test/storage-cleanup-ui.test.mjs` (vm slice)

**Interfaces:**
- Consumes: `GET/POST /api/storage/cleanup` (Task 3), `refreshStorageUsage()`, `refreshStorageBanner()` (Task 4).
- Produces in `public/app.js`: `cleanupGroupMarkup(category, data): string` (`category` is `"leftovers"` or `"posted"`; renders heading, `"N files, X MB"` total, a thumbnail per group using `previewUrl` with a tick box carrying `data-group-id`, a "Select all" control and a disabled "Free up X MB" button until something is ticked; an empty category renders "Nothing to clear here."); `cleanupConfirmText(category, fileCount, bytes): string` returning `This permanently deletes N files (X MB). This cannot be undone.` for leftovers and the same plus ` Their pictures will be removed from the posts that used them; captions and dates stay.` for posted; `loadCleanupCard()` and `runCleanup(category)` wiring the buttons.

- [ ] **Step 1: Write failing tests:** `cleanupConfirmText` exact strings for both categories and singular `1 file`; `cleanupGroupMarkup` shows the total and one checkbox per group with its `data-group-id`, the empty message for an empty category, and contains none of the words "orphan" or "Blob"; with `configured:false` the card text says storage isn't connected.
- [ ] **Step 2: Run** `node --test test/storage-cleanup-ui.test.mjs` — expect FAIL.
- [ ] **Step 3: Implement** the markup helpers and the card: load the scan when Settings opens (spinner, then groups; reopening Settings re-fetches and the server's 10-minute cache keeps that cheap); on "Free up", `window.confirm(cleanupConfirmText(...))`, POST the ticked group ids, then show "Freed X MB" (and a note listing how many couldn't be cleared), reload the card, `refreshStorageUsage()` and `refreshStorageBanner()`. Disable the button while a request runs so a double click sends one request.
- [ ] **Step 4: Run** `node --test test/*.test.mjs` — expect all pass.
- [ ] **Step 5: Commit** `git add public test/storage-cleanup-ui.test.mjs && git commit -m "Add Free up space card to Settings"`.

### Task 6: Docs and end-to-end check

**Files:**
- Modify: `README.md` (extend the "Asset performance (Vercel Blob limits)" section with a short "Free up space" paragraph and the 30-day and 7-day rules)

- [ ] **Step 1: Update the README** paragraph (what the groups mean, that deletion is permanent, the 7-day and 30-day holds, banner levels).
- [ ] **Step 2: Run the whole suite:** `node --test test/*.test.mjs` — expect 0 failures.
- [ ] **Step 3: Start the app locally** (`npm start`, or the project's launch config), open Settings, and confirm the card loads without errors (storage not connected locally is an acceptable message) and the banner hidden; check the browser console for errors.
- [ ] **Step 4: Dry-run against the live store** once deployed: open Free up space as a signed-in user and compare the leftover total with `npm run audit:blobs` for the same time (they should match within the 7-day/30-day holds). Do not delete from the live store as part of this task; the owner clears files.
- [ ] **Step 5: Commit** `git add README.md && git commit -m "Document the Free up space screen"`.
