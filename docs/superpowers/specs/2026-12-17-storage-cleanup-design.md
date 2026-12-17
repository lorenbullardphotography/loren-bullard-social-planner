# Storage cleanup screen: design

Status: draft for approval. Nothing is built.

## Intent and why

The planner's Vercel Blob store (1 GB cap) fills with files nothing uses anymore, and the only way to clean it today is a developer script. On 2026-12-17 an audit found 324 unused files (about 224 MB, roughly a third of the store), and the number was still growing. Loren's wife needs a way to free space inside the planner, in plain words, without help.

## Goals

- A "Free up space" area in Settings, next to the existing "Space available" bar.
- Two groups, in plain words (the word "orphaned" never appears):
  - **Leftover files**: pictures and videos no post, idea or asset uses anymore.
  - **Already posted**: uploads attached to posts that have already gone out to Instagram. The picture also lives on Instagram.
- Each group shows how much space it would free and thumbnails, with select-all and select-some, a confirm step, and a result ("Freed 42 MB").
- The existing storage bar refreshes after a clean-up.
- A "heads up" banner when storage is getting full (see "Storage heads-up banner").
- Fix the cause of the leak so leftovers stop piling up (see "The leak").

## Non-goals

- A "Biggest files" group (possible later).
- Backups or a trash can for deleted files. Deletion is permanent and the confirm step says so.
- Changing who can delete (see constraints).
- Migrating or restructuring blob storage, or moving off Vercel Blob.

## Anti-goals

- Deleting any file a post, idea, asset or recently deleted (undoable) item still uses. A wrong "safe" label is the failure that matters most.
- Making the Hobby plan limits worse. Scanning must not call Blob `list()` more than about once per 10 minutes.

## Constraints from how the app works today

- Production uses row storage. `DELETE /api/assets/:id` soft-deletes the row (`planner_assets.deleted_at`) and keeps its data so the delete can be undone from Activity. It never removes blob files. So every file of a deleted post stays in the store, and its image links remain inside the soft-deleted row and the undo record.
- Only the old whole-planner save path (`server.mjs`, around line 1410) calls `deleteBlobUrl`, and it handles only `post.image`, never `images[]` or `coverImage`. That path is disabled when row storage is on.
- Published (`status: posted`) posts are sourced from the legacy `planner-data` document, not from row storage (see `lib/planner-service.mjs` and the comment in `lib/planner-repository.mjs` above `listActiveNonPostedAssets`).
- A post's picture links live in `image`, `images[]` and `coverImage`. Every uploaded image has a thumbnail at `planner/thumbs/<uuid>.jpg` (`lib/thumbnail-urls.mjs`). Canva posts do not use thumbnails.
- Blob `list()` is an advanced operation (Hobby cap 2,000 a month). `createUsageCache` in `lib/blob-usage-cache.mjs` already caches the total size for 10 minutes.
- The existing audit logic in `scripts/audit-orphaned-blobs.mjs` (`extractBlobPathnames`, `findOrphans`) is tested and should be reused, moved to a shared `lib/` module so the script and the server use one copy.
- `public/app.js` is a classic script and cannot import from `lib/`. Tests load slices of it into `vm` contexts.
- Today any signed-in team member can delete assets. The cleanup follows the same rule.

## Approaches considered

1. **Scan when the screen opens (chosen).** The server lists the store, gathers every link in use, and classifies files on demand, cached for about 10 minutes. No new storage. Always matches reality. Reuses the audit code.
2. **A running registry of every upload.** Fast to open, but needs a new table, a back-fill of about 400 files, and any missed upload makes it wrong. Too much machinery for this store.
3. **Only fix the cause, no screen.** Does not clear the existing 300+ files and gives no control. Rejected, but its useful part is included below.

## The leak (the "fix")

Because a deleted post can be undone, its files must not be removed at delete time. So the fix has two parts:

1. Leftover detection treats every link in a post (`image`, `images[]`, `coverImage`, plus thumbnails) as part of that post, so carousel and cover files are found.
2. Files only referenced by a post deleted more than 30 days ago become "Leftover files". Files from posts deleted within the last 30 days are held back, so Undo still works.
3. The old whole-save path (`deleteBlobUrl` caller) is fixed to remove `images[]` and `coverImage` as well, so that path stops leaking too.

## Storage heads-up banner

The app already knows total Blob size against the 1 GB cap (`blobUsage()` in `server.mjs`, served by `GET /api/storage/usage`, cached and persisted). It cannot know Vercel's other limits (Blob data transfer, Fast Origin Transfer, operation counts): Vercel measures those and only its dashboard shows them.

- At 70% of the cap or more, show a calm banner near the top of the planner: "Heads up: 720 MB of 1 GB used." with a "Free up space" link that opens Settings at the cleanup card.
- At 90% or more, the banner turns firmer ("Almost full: 940 MB of 1 GB used. Free up space so uploads keep working.").
- Below 70% nothing shows. Dismissing hides it for that browser until the level changes (for example it crosses 90%); it reappears after a clean-up only if still over 70%.
- Reuses the existing usage call and its 10-minute cache. No new Blob `list()` calls and no new secrets. If storage usage is unavailable, show nothing.
- Wording uses plain terms: "storage" and "space", never "Blob" in the banner text.
- Thresholds (70/90) are named constants so they can be tuned.

Not included now: warnings about data transfer and Fast Origin Transfer. Doing that inside the app would need a read-only Vercel access token and the app asking Vercel for its own usage. That is future work; the scheduled monthly check (`blob-usage-monthly-check`) covers those limits outside the app for now.

## Classification rules

Gather "in use" links from: active assets and ideas (row storage), published posts and settings (legacy `planner-data` document), and soft-deleted assets or ideas whose `deleted_at` is within the last 30 days. Include undo payloads for recent deletes.

- **Leftover files**: a blob under `planner/` that is not in the "in use" set, was uploaded more than 7 days ago, and (for a thumbnail) has no in-use original.
- **Already posted**: blobs used only by posts with `status: posted` (upload source, not Instagram-hosted images). Clearing removes the files and sets that post's `image`, `images[]` and `coverImage` to empty and records an activity entry ("removed the stored picture"); caption, date and the rest stay.
- Files outside `planner/` are ignored.

## Behavior

- Settings gets a "Free up space" card. It loads the scan when opened (spinner, then the groups). A refresh button re-scans (still limited by the cache).
- Per group: a total ("38 files, 42 MB"), a thumbnail grid, tick boxes, "Select all", and a "Free up N MB" button that opens a plain confirm: "This permanently deletes N files. This cannot be undone."
- After deleting: the result message, updated groups, and the "Space available" bar refreshed (invalidate the usage cache).
- Deletion is done by the server in batches; a failed file is reported, not silently skipped.
- Only files that are still classified as deletable at delete time are removed: the server re-checks each requested file against a fresh classification and refuses anything now in use. The browser never sends a free-form path to delete.

## Decisions made for them (change any)

- Grace period 30 days for deleted posts, minimum file age 7 days.
- Any signed-in team member can use it (same as deleting assets today).
- Deletion is permanent, no backup, with a confirm step.
- A single group view; "Biggest files" is later work.
- Banner at 70% (calm) and 90% (firm), dismissible per browser until the level changes.

## Left to the builder

- Endpoint names and shapes, for example `GET /api/storage/cleanup` and `POST /api/storage/cleanup`.
- Where the classifier lives (suggested: `lib/storage-cleanup.mjs`, pure functions taking the blob list and the in-use set).
- How "Already posted" edits flow through the legacy document write path.
- Visual styling consistent with the existing settings cards.

## Testing

- Unit tests for the classifier: in-use files kept; carousel and cover files kept while their post lives; soft-deleted within 30 days kept; older than 30 days offered; under 7 days old held back; thumbnails follow their original; unknown paths ignored.
- Server tests: delete refuses anything now in use, and refuses paths outside `planner/`.
- UI tests with the existing `vm` pattern for the settings card rendering and the confirm text.
- Banner tests: hidden below 70%, calm at 70-89%, firm at 90%+, hidden when usage is unavailable, dismissal holds until the level changes, wording has no technical terms.
- Manual check on a copy or on the live store with a dry-run view before the first real delete.
