# @xeplr/imports

Data imports as a drop-in module. Upload a CSV, Excel, JSON or Parquet file and check it against the table it is going into. Then load it as a **New table**, an **Append** or a **Replace**. Afterwards you can see and download the rows the database refused, and roll the import back. One package holds the routes, the access catalog and the settings. The screen is [`ImportsPage` in `@xeplr/ui-utils`](https://www.npmjs.com/package/@xeplr/ui-utils).

## What you get

- **Big files, no waiting.** CSV, Excel, JSON and Parquet files of hundreds of megabytes upload and load in the background, with live progress and a stop button.
- **New table, append or replace.** You choose what happens to the table. A typo in a table's name is caught, so it never turns into a new table.
- **Replace without risk.** The table is only swapped once every row has loaded. An import that fails or is stopped leaves your data exactly as it was.
- **Checked before it loads.** The file's columns are compared with the table first. You see what will be refused, what will be left empty and what matches, before anything is touched.
- **Copy-paste damage repaired.** Rows that a paste from another system folded into one cell are found and put back.
- **Nothing silently lost.** Every row the database refuses is kept with the reason. View it, copy it, or download it as Excel to fix and load again.
- **Full history and undo.** Every import is recorded with who ran it, where it went and how it went, and can be rolled back.
- **Or just keep the files.** Photos, PDFs, drawings: many files at once into a folder of the company's own area, with a comment, loaded into nothing. Listed in the history like an import; other features read the folder (BI's image labelling).
- **Drop-in.** One router and one screen, and the app supplies only its database connections.

**Parquet** needs `@duckdb/node-api` installed in the app (an optional peer of `@xeplr/actions`, which reads Parquet through DuckDB). Its columns keep their own types in the table: a number stays a number, a date a date, a yes/no a boolean. Without DuckDB a Parquet file is refused when it is read, saying what to install.

**Files larger than `UPLOAD_MAX_MB`** — gigabytes — need sending in pieces rather than in one request. That is the app's to provide: a file sent another way into the tenant's `uploads/` folder is imported like any other (`POST /inspect` and `/commit` take any `filePath` inside it). `ImportsPage`'s `upload` prop (`@xeplr/ui-utils`) is where an app plugs its own sender in.

Every step underneath is [`@xeplr/actions`](https://www.npmjs.com/package/@xeplr/actions): its file readers, the uploader, the error table and staged loads. This package puts those steps behind HTTP and leaves the app only what is its own.

## Using it

```js
var imports = require('@xeplr/imports');

// routes — mounted at /imports (the access catalog assumes that path)
router.use('/imports', imports.router({
  auth: auth.mtMembershipGate,                         // the app's gate, run before every route
  service: 'my-app',                                   // names this app's import records
  resolveTarget: async function(connectionId, dbInfoId, req) {
    // the database a file loads into, as a login the @xeplr/actions drivers take
    return { dbType: 'postgres', dbConnection: { host, port, user, password, database } };   // or null
  },
  listTargets: async function(req) {
    // the databases this caller may import into, for the picker and for history's labels
    return [{ connectionId: 'c1', label: 'Warehouse', databases: [{ id: 'd1', label: 'sales' }] }];
  }
}));
```

```js
// env.required.js
module.exports = [].concat(imports.requiredEnv /* , … */);
```

```
# .env
XEPLR_DATA_DIR=/srv/xeplr-data           # required, absolute: each tenant's files under it
XCFG_DB_NAME=xeplr_configs               # required: where import records live
XEPLR_AUTH_MIGRATIONS=…,/…/node_modules/@xeplr/imports/migrations-auth
```

On the screen side, add one route for `<ImportsPage/>` and a drawer entry. That is the whole of it.

### What the app supplies, and why only that

| | why it is the app's |
|---|---|
| `auth` | who may call these routes is decided by the app's sign-in, as for every other route |
| `resolveTarget(connectionId, dbInfoId, req)` | where the app keeps its connections, and which of them a caller may use, is its own business. Return `null` for one the caller may not use, and the route answers 404 |
| `listTargets(req)` | the same connections, as a list for the picker |
| `service` | names this app's rows in the shared `import_meta` table. Or pass `config`, an `attachConfig()` instance the app already has |
| `userNames(ids)` (optional) | names for records made before the importer's name was stored on them |
| `beforeCommit(req, file)` (optional) | the app's own checks before an import starts, with `file` = `{ filePath, format, size, connectionId, dbInfoId, mappings }` (the file already checked to be the tenant's own). Throw to refuse: answered with the error's `status` (default 400), message and `code`, and the file stays for another try. For a plan's limits — rows in a file, room in the database |
| `afterImport(req, done)` (optional) | heard once an import's loads have ended, inside the run (the importer's company and workspace), with `done` = `{ connectionId, dbInfoId, results }` (each part's `{ targetTable, success, rows, dropped, … }`). Only when at least one part loaded. For what the app keeps about a database — BI rebuilds Ask's digest and index of it, so a new table is seen at once. Its error is logged and never fails the import |
| `runStore` (optional) | where runs are kept so **any** of the app's processes can answer `GET /runs/:id` and ✕: an `@xeplr/utils` `RunStore` the app already keeps its own runs in. Without it, `RunStore.fromEnv()`, which reads `XEPLR_RUNS_STORE` (see Settings) |
| `publish(userId, event)` (optional) | the app's event stream (SSE). A check's and an import's progress and ending are told to the person who started them, so the page waits on the stream instead of asking every second. Pass the app's **own** publisher, e.g. `function(userId, e) { sse.publish('user:' + userId + ':imports', e); }` with the app's `@xeplr/base-apis` `sse`: this package's copy of base-apis is not the one the app's stream is attached to, so publishing through it would reach nobody. Without it the page asks `GET /runs/:id` |

Tenancy comes from the app's `mtMiddleware`, as it does for its other routes. Each import record carries `mtId1`/`mtId2`, and history reads them back through the tenant filter, so another company's or workspace's imports are simply not found. Import records live in `xeplr_configs` and are application-scoped (`registerApplication()` at startup).

Database drivers are the app's own: install `pg`, `mysql2`, `mssql` or `@duckdb/node-api` for each kind of database it imports into. The file readers (CSV, Excel) come with this package.

## Settings

**From 1.x (2.0.0):** `UPLOAD_DIR` is gone — set `XEPLR_DATA_DIR` (in `requiredEnv`), and call `@xeplr/db`'s `registerApplication()` at boot. Uploads now live per tenant.

| Variable | Required | Meaning |
|---|---|---|
| `XEPLR_DATA_DIR` | **yes**, absolute (`@xeplr/actions`) | The data root. An upload is staged in the requesting tenant's own `uploads/` folder under it (`<root>/<app>/<company>/<workspace>/uploads`) until imported; a dropped-rows download is written in its `tmp/` for the moment it is sent. Asked per request, so one company's files never sit beside another's. Never defaulted: a missing, relative or absent one is refused by name. |
| `XCFG_DB_NAME` | **yes** | The `xeplr_configs` database holding `import_meta`. The login is `XCFG_DB_CONNECTION_INFO_ENCRYPTED`, or the shared `XEPLR_DB_CONNECTION` (`@xeplr/db`) |
| `UPLOAD_MAX_MB` | no | The largest file accepted, default 500. Files go to disk and are streamed, so this costs disk, not memory. A proxy in front (nginx `client_max_body_size`) must allow at least as much |
| `XEPLR_RUNS_STORE` | **with several processes** | `redis` or `memory`: where a check's and an import's run is kept, unless the app passes `runStore`. `memory` is right for one process. **With several** (Node's cluster, or several servers behind one address) it must be `redis` (the Redis of `@xeplr/utils`' cache: `REDIS_HOST`, `REDIS_PORT`, …), or a ✕ or a "how far" landing on another process finds nothing. Unset in a cluster worker, the router refuses to start, naming it; several servers that are not one cluster cannot be detected, so set it there |
| `IMPORT_TIME_LIMIT_MINUTES` | no | How long an import, or a check run in the background, may run before it is stopped, default 60 |

## Routes

Mounted at `/imports`:

| Method | Path | |
|---|---|---|
| POST | `/files` | The file (multipart, field `file`) → `{ filePath, fileName, originalName, size }` |
| POST | `/inspect` | `{ filePath }` → `{ format, sheets?, checks, rows }`. **`rows`** is each part's row count, read in the same pass as the check (`{ [part]: { rows, over } }`, part `''` for a CSV/JSON/Parquet file, the sheet name for Excel), so a file whose rows cannot be read says so before anything is imported. Past 1,000,000 rows the count stops: `{ rows: null, over: 1000000 }` — "more than", never a guess. `checks` lists what is wrong before anything loads: rows pasted into one cell, with "Recover them" as a choice. A part with more than **1,000,000 rows is not checked at all** (`CHECK_MAX_ROWS`): checking only its start would say nothing about the rest. A CSV's rows are estimated from its first MB, nothing more is read, and `checks` carries a note with no fix: `{ key: 'notChecked', message: 'Not checked for rows pasted into one cell: the file has more than 1,000,000 rows.' }`. With `background: true` → `202 { runId }`, and the same answer is the run's `result`: the check reads **every row** of a CSV or Excel sheet, which on a file of gigabytes takes minutes, past any proxy's wait for an answer (nginx gives up after 60 s with a 504). `@xeplr/ui-utils` 1.1.10+ always asks for it this way |
| POST | `/check-target` | `{ filePath, sheet?, connectionId, dbInfoId, targetTable }` → `{ exists, matched, extra, missing: [{ name, required }] }` |
| POST | `/commit` | `{ filePath, connectionId, dbInfoId, originalFileName?, mappings: [{ sheet?, targetTable, mode, repairPastedRows?, primaryKeys? }] }` → **202** `{ runId }`. The import runs in the background. The same file is never imported twice at once (409) |
| GET | `/runs/:id` | `{ kind: check \| import, status: running \| complete \| error \| stopped, progress, result, error }`. An import's `result` is `{ results }`, a check's is the inspect answer. A check's `progress` is `{ phase: 'checking', part, parts, sheet, rowsRead, bytesRead, bytes }` (`bytesRead` null for Excel). A run is shown only to the person who started it. Kept an hour after it ends |
| POST | `/runs/:id/stop` | Stops an import within a batch, a check within a row |

**Told, not only asked.** With `publish`, every run is told to its starter's stream by the process doing the work: while running at most once a second, then once when it ends, carrying the result. The event is `{ type: 'import-run', runId, kind, status, progress, result, error }`, the same fields `GET /runs/:id` answers. A page subscribes before it starts a run and asks `GET /runs/:id` once after, so a run that ended before its event could be heard is not missed.

**From any process.** A run is an `@xeplr/utils` `RunRegistry`: its work and stop switch stay in the process doing it, and what it says about itself is kept in the `RunStore`. `GET /runs/:id` reads it from whichever process answers, and `/stop` reaches the process with the work. "One import per file at a time" is a claim in the same store, so a second press landing on another process is refused (409) too.
| GET | `/targets` | `listTargets` |
| GET | `/history` | Past imports, newest first: `{ id, originalFileName, part, targetTable, destination, status, mode, versioned, totalRows, rowsLoaded, rowsDropped, errorMessage, createdByName, startedAt }`. A kept upload: `kind: 'files'`, `originalFileName` = its comment, `destination` = `Folder · Furniture / 2026-12`, plus `folder`, `comment`, `fileCount`, `bytes`; it cannot be rolled back (400) |
| GET | `/history/:id/dropped` | The rows the database refused, from `<table>_import_errors`: `{ columns, rows: [{ rowNum, reason, values }], total, dropped }`, the first 1,000 |
| GET | `/history/:id/dropped/file` | The same rows as .xlsx: the file's columns only, header in row 1, so it imports again once fixed. The reason is not a column, because it would be refused on the way back in |
| POST | `/history/:id/rollback` | Deletes what the import loaded, and puts back what it overwrote when the load was kept (`versioned`). Answers `{ mainDeleted, errorDeleted, restored }` |
| POST | `/history/:id/delete` | Removes the record only. The data stays |
| POST | `/keep` | **Keep the files**: multipart `files` (many, each up to `UPLOAD_MAX_MB`), fields `folder` (`Furniture / 2026-12`: 1–3 names of letters, digits, spaces, `- _ .`) and `comment` → 201 `{ id, folder, files, bytes, names }`. Stored in the tenant's own `files/<folder>/`, loaded into nothing; a name already there gets ` (2)`, never replaced. One history row, `kind: 'files'` |
| GET | `/folders` | The kept-files folders: `{ dataArray: [{ folder, files, bytes }] }` (parents listed too) |

A commit result per part is `{ targetTable, sheet, success, rows, dropped, jobId, recovered, error }`.

## The rules

- **Modes.** A **New table** must not exist yet. **Append** and **Replace** need one that does, so a typo is never a fresh table. A **Replace** is staged: the rows load into a staging table, then one transaction empties the table and moves them in. A Replace that fails or is stopped leaves the table as it was. See [`@xeplr/actions` Import modes](https://www.npmjs.com/package/@xeplr/actions#import-modes).
- **Rollback is refused for a Replace**, because the rows it replaced are gone. It is also refused for an upsert (`primaryKeys`), which may only have updated rows that already existed.
- **Unless the load was kept.** When the app registers a versions plug-in (`@xeplr/actions` `setVersioning`), a load it keeps is recorded `versioned`, and `/history` says so. Rolling one back removes its rows and puts back the rows it replaced or changed (`restored`: how many). A load the plug-in no longer keeps is refused with the plug-in's reason.
- **Refused rows are kept.** Each row the database refuses goes to `<table>_import_errors` with its place in the file and the reason, so it can be seen, fixed and loaded again. An import gives up after five refusals in a row, and rows after that are counted but not kept.
- **Kept files stay in their folder.** A folder name is checked (`lib/kept.js folderName()`): never `..`, never outside the tenant's `files/`, at most three levels. Exported for the app: `kept.filesIn(folder)`, `kept.listFolders()`, `kept.folderPath(folder)`.
- **A filePath is checked.** It comes from the client, so only a file in the requesting tenant's own `uploads/` is accepted — never a file elsewhere on the server, and never another company's or workspace's upload (`../` and links followed first). A file the import cannot read is removed at inspect, and an imported file is removed when its import ends.

## Exports

| export | |
|---|---|
| `router(options)` | the routes below, for the app to mount at `/imports` |
| `catalog` | every route `router()` serves, with its group (see "Every route is registered") |
| `requiredEnv` | the settings to spread into the app's `env.required.js` |
| `authMigrationsDir` | `migrations-auth/`, for the app's `XEPLR_AUTH_MIGRATIONS` |
| `MODES` | the import modes `/commit` accepts |
| `kept` | kept files, no HTTP: `listFolders()`, `filesIn(folder)`, `folderPath(folder)`, `folderName(given)` — for a feature that reads a kept folder |

## Access

### Every route is registered

`imports.catalog` lists every route `router()` serves, with its group. Mount the two together with `@xeplr/base-apis` 3.3 (`routes: { '/imports': { router: imports.router({ … }), catalog: imports.catalog } }`) and each route is registered with **your** auth at startup, with your prefix in front (`POST /imports/commit`), mapped to Super Admin only. Paths in the catalog are relative to the router, so the same package mounted elsewhere gets the right rows for that mount. Under `/imports` the names are exactly the rows `migrations-auth/` already ships, so an app that has both gets no duplicates.

| group | routes |
|---|---|
| `imports:view` | `GET /runs/:id`, `/targets`, `/history`, `/history/:id/dropped`, `/history/:id/dropped/file`, `/folders` |
| `imports:create` | `POST /files`, `/inspect`, `/check-target`, `/commit`, `/runs/:id/stop`, `/keep` |
| `imports:edit` | `POST /history/:id/rollback`, `/history/:id/delete` |

No menus: the screen and its drawer entry are the app's own. **Your app grants the groups to its roles**, in its own `migrations-auth/` (by group name) or on the Access Matrix; until then only Super Admin may use routes the catalog registered. `test/catalog.test.js` lists the real router and fails when a route is missing from the catalog, the catalog names one that does not exist, or a name under `/imports` differs from the shipped rows.

### Permissions (`migrations-auth/`)

`migrations-auth/0001_imports_access.sql` (and `0002_imports_kept_files.sql`: `/keep`, `/folders`) registers every route by group: `imports:view` (history, dropped rows, runs, targets), `imports:create` (upload, inspect, check, commit, stop) and `imports:edit` (rollback, delete). It maps all of them to Super Admin and CompanyAdmin. Loading data into a company's databases is an administrator's job, so Creator and Viewer get none. An app that wants them to can map those roles in its own migration. Inserts are idempotent.

## Tests

```
PG_HOST=… PG_PORT=… PG_USER=… PG_PASSWORD=… PG_DATABASE=… npm test
```

The real router runs in an Express app, against real Postgres and a throwaway `xeplr_config_imports_test`. The tests cover:

- refused paths and types
- pasted rows found and recovered
- each mode and its refusals
- a Parquet file inspected, checked and loaded with its own types (a timestamp, a boolean, a number)
- refused rows shown and downloaded
- history scoped to a workspace
- rollback, with a Replace refused, and a Replace a versions plug-in kept rolled back to the old rows
- delete
- a stopped Replace leaving the table untouched
- runs that only their importer can see
- a 2,000,000-row CSV: its check skipped at once with the note; several processes (two app instances, each with its own Redis connections): its import started on one is seen and stopped from the other, nobody else sees or stops it, and a second import of the same file on the other is refused
- a 300,000-row CSV checked in the background: told to the stream with how far it read and the same answer as the plain inspect, stoppable; its import told the same way

Without `PG_HOST`, only the startup checks run.
