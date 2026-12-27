# @xeplr/imports — map

Data imports as a drop-in Express router (`/imports`): upload a CSV/Excel/JSON/Parquet file, check it,
load it as New / Append / Replace in the background, see dropped rows, roll back. Mounted by BI and other
@xeplr apps; the screen is `ImportsPage` in `@xeplr/ui-utils`. NOT the loader itself: every step is
`@xeplr/actions` (file-upload, uploader, formats) — this package only orders them behind HTTP.

## Where things are
- `index.js` — exports `router` (lib/router.js), `catalog` (lib/catalog.js), `kept` (lib/kept.js), `requiredEnv` (actions' `XEPLR_DATA_DIR` + `XCFG_DB_NAME`), `authMigrationsDir`, `MODES`.
- `lib/router.js` — `createRouter(options)`: every route, `fileOf()` (body filePath → checked file + format), `targetOf()` (app's `resolveTarget`), `jobOf()` (import_meta by id, this `service`), `progressFor()`, `handle()` (async → 500/err.status).
- `lib/imports.js` — no HTTP: `uploadDir()` (tenant `uploads/` via `dataDir.resolve`), `uploadedFile()` (client path → only inside that dir), `formatOf()` (`EXT_TO_FORMAT`), `settings()` (UPLOAD_MAX_MB, IMPORT_TIME_LIMIT_MINUTES), `listSheets()`, `inspectFile()`/`inspectChecks()`/`countRows()` (pasted-rows scan, `CHECK_MAX_ROWS` = 1,000,000), `checkTarget()` (→ `uploader.compareToTable`), `loadPart()` (→ `runAction(builtins.fileUpload)`), `rollback()`, `droppedRows()`, `droppedRowsFile()` (.xlsx), `modeOf()`, `versionedOf()` (meta.versioned).
- `lib/kept.js` — KEEP THE FILES, no HTTP: `folderName()` (1–3 safe names), `folderPath()` (tenant `files/<folder>`), `listFolders()`, `filesIn()`, `placeIn()` (" (2)" on a clash), `keep()` (move uploads in + one `import_meta` row, `details.kind = 'files'`). Router: `POST /keep` (multer `.array('files')`, destination = `uploadDir()` asked in the request; received files removed before the answer), `GET /folders`; `/history` maps `kind: 'files'` rows; rollback refuses them.
- `lib/runs.js` — `runsFor(store, tell)`: background runs on `@xeplr/utils` `RunRegistry` (id prefix `imp_`, kept 1 h); `onChange` publishes `{ type: 'import-run', … }` through the app's `publish`.
- `lib/catalog.js` — every route `router()` serves with its group (`imports:view|create|edit`), paths relative to the router; no menus. The host mounts `{ router, catalog }` with base-apis 3.3 `createApp` routes, which registers each with its auth under the host's prefix.
- `migrations-auth/0001_imports_access.sql`, `0002_imports_kept_files.sql` (`/keep`, `/folders`) — `apis` rows by group (`imports:view|create|edit`) + mappings to Super Admin and CompanyAdmin only.
- `test/catalog.test.js` — catalog == the real router (devDep `@xeplr/auth` `catalogCheck`), and under `/imports` == the path rows in `migrations-auth/`; no DB.
- `test/imports.test.js` — the rest; `test/fixtures/pasted-rows.xlsx`.

## Flow
- POST `/files` → base-apis `uploadRoute({ destination: imports.uploadDir })` → `{ filePath }`.
- POST `/inspect` → `fileOf()` → `imports.listSheets()` + `inspectFile()`; `background: true` → `runs.start()` → 202 `{ runId }`.
- POST `/check-target` → `targetOf()` → `imports.checkTarget()` → `uploader.compareToTable()`.
- POST `/commit` → validate mappings/`MODES` → `targetOf()` → `options.beforeCommit()` → `store.claim('import-file:'+path)` (409 if taken) → `runs.start()` → per mapping `imports.loadPart()` (file-upload action, `system.signal`, `mtId1/mtId2` from `getMtContext()`) → `options.afterImport(req, { connectionId, dbInfoId, results })` when a part loaded (error logged, never the run's) → finally release claim + delete the file.
- GET `/runs/:id`, POST `/runs/:id/stop` → `runs.view()/stop()` (only the starter's own runs).
- `/history*` → `config.ImportMeta` (xeplr_configs via actions `attachConfig`) → `droppedRows()` reads `<table>_import_errors`; rollback refuses non-completed, and Replace and upsert unless `versionedOf(job)` (the versions plug-in kept it), before `uploader.rollback()`; answers `restored`.

## To change X, edit Y
- A new route → `lib/router.js` + its line in `lib/catalog.js` (`test/catalog.test.js` fails otherwise) + a row in `migrations-auth/` (new file or idempotent addition; workspace CLAUDE.md "Every new route gets a migration entry") + README Routes.
- What the app must supply / new router option → `createRouter()` option checks + README "What the app supplies".
- Accepted file types → `lib/imports.js EXT_TO_FORMAT` (reader itself lives in `@xeplr/actions/lib/formats`).
- Pre-import checks (pasted rows, row counts, the 1M cap) → `inspectFile()`, `inspectChecks()`, `countRows()`, `CHECK_MAX_ROWS`.
- What one part's load passes to the action → `loadPart()`; per-part result shape → the `results.push` in `/commit`.
- History columns → `/history` handler mapping of `import_meta` rows.
- Dropped-rows view/download limits → `DROPPED_VIEW_ROWS`, `DROPPED_FILE_ROWS`, `droppedRowsFile()`.
- Run events / keep time → `lib/runs.js` (`KEEP_MS`, the event object).
- Upload size / time limit defaults → `settings()`.
- Which roles reach imports → an app's own migration (not this package's 0001, which stays admin-only).

## Rules and traps
- `filePath` comes from the client: always go through `fileOf()` → `uploadedFile()`, which only accepts a file in the requesting tenant's own `uploads/`. Never open a body path directly.
- Upload folder is asked per request (`uploadDir()`), never fixed at startup — it depends on the tenant in `getMtContext()`.
- `service` (or `config`) is required: it scopes rows in the shared `import_meta`; records are application-scoped, so the app must `registerApplication()` at boot.
- `XEPLR_RUNS_STORE` must be `redis` with several processes (RunStore.fromEnv refuses unset in a cluster worker); one-import-per-file is a store claim, with `inFlight` as the single-process fallback.
- `publish` must be the app's own SSE publisher — this package's copy of base-apis is a different instance.
- `/history/:id/delete` only sets `isActive: false`; data stays.
- Router mount path `/imports` is assumed by `migrations-auth/` names; `lib/catalog.js` is mount-relative and must stay name-identical to those rows under `/imports` (the test checks), or BI gets duplicate rows.
- Stop reaches the DB through actions' uploader/driver (`signal` in `system`); keep passing it.

## Test
- `npm test` = `node --test test/*.test.js`. Needs `PG_HOST PG_PORT PG_USER PG_PASSWORD PG_DATABASE` (target DB, default `postgres`); creates throwaway `xeplr_config_imports_test`. Without `PG_HOST` only startup checks run.
- Local: `PG_HOST=localhost PG_PORT=5432 PG_USER=vikasbhandari PG_PASSWORD= PG_DATABASE=postgres npm test`.
- The multi-process test needs Redis (`@xeplr/utils` cache settings, `REDIS_HOST`…); skipped if `ping` fails. The test sets its own temp `XEPLR_DATA_DIR`.
