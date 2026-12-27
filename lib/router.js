// THE IMPORT ROUTES, mounted whole by an app:
//
//   router.use('/imports', imports.router({ auth, resolveTarget, listTargets, service }))
//
//   POST /files                       the file (multipart "file") → { filePath, … }
//   POST /inspect                     { filePath } → { format, sheets?, checks }
//                                     { filePath, background: true } → 202 { runId }, the same answer
//                                     as the run's result — it reads every row of a CSV
//   POST /check-target                { filePath, sheet?, connectionId, dbInfoId, targetTable } → { exists, matched, extra, missing }
//   POST /commit                      { filePath, connectionId, dbInfoId, originalFileName?, mappings } → 202 { runId }
//   GET  /runs/:id                    { kind, status, progress, result, error } — the caller's own runs only
//   POST /runs/:id/stop
//   GET  /targets                     the databases a person may import into (the app's listTargets)
//   GET  /history                     past imports, newest first
//   GET  /history/:id/dropped         the rows the database refused, with reasons
//   GET  /history/:id/dropped/file    the same rows as .xlsx, to fix and import again
//   POST /history/:id/rollback        delete what the import loaded, and put back what it overwrote when kept (else not a Replace, not an upsert)
//   POST /history/:id/delete          remove the record only
//   POST /keep                        files kept as they are, loaded into nothing (multipart "files", many;
//                                     fields folder, comment) → { id, folder, files, bytes, names }
//   GET  /folders                     the kept-files folders: [{ folder, files, bytes }]
//
// The app supplies only what is its own: who may call these (auth), its
// connections (resolveTarget, listTargets), and — when it has an event
// stream — how to tell a person about their run (publish; see runs.js), and
// where runs are kept so any of its processes can follow and stop them
// (runStore; see runs.js). Tenancy comes from the app's
// mtMiddleware, as for every other route: import records carry mtId1/mtId2 and
// are read back through the tenant filter.

var fs = require('fs');
var path = require('path');
var crypto = require('crypto');
var express = require('express');
var { uploadRoute } = require('@xeplr/base-apis');
var { getMtContext, getApplicationId } = require('@xeplr/db');
var { RunStore } = require('@xeplr/utils');
var { attachConfig, dataDir } = require('@xeplr/actions');
var imports = require('./imports');
var runsFor = require('./runs');
var kept = require('./kept');
var multer = require('multer');

/**
 * @param {object} options
 * @param {Function|Function[]} options.auth - middleware run before every route (the app's gate)
 * @param {(connectionId, dbInfoId, req) => Promise<{ dbType, dbConnection, label? } | null>} options.resolveTarget
 *        the database a part loads into, as a login the drivers take; null when it is not one this caller may use
 * @param {(req) => Promise<[{ connectionId, label, databases: [{ id, label }] }]>} options.listTargets
 *        the databases this caller may import into, for the picker and for history's labels
 * @param {string} [options.service] - names this app's import records (import_meta.service). Required without `config`.
 * @param {object} [options.config] - an @xeplr/actions attachConfig() instance the app already has; else one is made
 * @param {(userIds: string[]) => Promise<{ [id]: string }>} [options.userNames] - names for records made before
 *        the importer's name was kept on them
 * @param {(userId: string, event: object) => void} [options.publish] - the app's event stream: a check's and an
 *        import's progress and ending go to the person who started it (runs.js has the event). Without it the
 *        page asks GET /runs/:id. Pass the app's own publisher (its @xeplr/base-apis sse) — this package's copy
 *        of base-apis is not the one the app's stream is attached to.
 * @param {(req, file: { filePath, format, size, connectionId, dbInfoId, mappings }) => Promise<void>} [options.beforeCommit]
 *        the app's own checks before an import starts (a plan's limits: rows in the file, room in the database).
 *        Throw to refuse: answered with the error's `status` (default 400), its message, and its `code`.
 * @param {(req, done: { connectionId, dbInfoId, results }) => Promise<void>} [options.afterImport]
 *        heard once an import's loads have ended, in the run (the importer's company and workspace), with each
 *        part's result ({ targetTable, success, rows, … }) — for what the app keeps about a database (BI: Ask's
 *        digest and index). Not heard when nothing was loaded (stopped first). Its error is logged, never the run's.
 * @param {object} [options.runStore] - an @xeplr/utils RunStore the app already keeps its runs in. Default
 *        RunStore.fromEnv() (XEPLR_RUNS_STORE): memory in one process, Redis across several — refused unset in a
 *        cluster worker, so a ✕ is never lost on another process.
 */
function createRouter(options) {
  options = options || {};
  if (!options.resolveTarget) throw new Error('@xeplr/imports: router() needs resolveTarget(connectionId, dbInfoId, req)');
  if (!options.listTargets) throw new Error('@xeplr/imports: router() needs listTargets(req)');
  var config = options.config || (options.service ? attachConfig({ service: options.service }) : null);
  if (!config) throw new Error('@xeplr/imports: router() needs `service` (names this app\'s import records) or `config`');
  var s = imports.settings();
  var router = express.Router();
  var auth = options.auth ? (Array.isArray(options.auth) ? options.auth : [options.auth]) : [];
  var inFlight = new Set();
  var tell = typeof options.publish === 'function' ? options.publish : null;
  var store = options.runStore || RunStore.fromEnv({ prefix: function() { return 'xruns:v1:' + (getApplicationId() || 'app'); } });
  var runs = runsFor(store, tell);

  if (auth.length) router.use(auth);
  router.use(function(req, res, next) { config.ready().then(function() { next(); }, next); });
  router.use(express.json({ limit: '1mb' }));

  // The file itself — @xeplr/base-apis' generic receive-and-store.
  // Into the requesting tenant's own uploads/ (imports.uploadDir), asked per
  // upload: the folder depends on who is asking.
  router.use('/files', uploadRoute({ destination: function() { return imports.uploadDir(); }, maxSize: s.maxUploadMb * 1024 * 1024 }));

  // KEEP THE FILES: many files at once, each up to the upload limit, into a
  // folder of the tenant's own files/ (lib/kept.js), recorded in the history.
  // Received into this tenant's uploads/ first — its folder asked while the
  // request is handled, never when multer reads the bytes — then moved.
  var keepUpload = multer({
    storage: multer.diskStorage({
      destination: function(req, file, cb) { cb(null, req.xeplrKeepDir); },
      filename: function(req, file, cb) { cb(null, 'keep-' + crypto.randomBytes(12).toString('hex')); }
    }),
    limits: { fileSize: s.maxUploadMb * 1024 * 1024, files: 2000 }
  }).array('files', 2000);
  router.post('/keep', function(req, res, next) {
    try { req.xeplrKeepDir = imports.uploadDir(); } catch (err) { return res.status(err.status || 400).json({ error: err.message }); }
    keepUpload(req, res, function(err) {
      if (err) {
        var tooBig = err.code === 'LIMIT_FILE_SIZE';
        return res.status(tooBig ? 413 : 400).json({ error: tooBig ? 'A file is bigger than ' + s.maxUploadMb + ' MB, the upload limit.' : err.message });
      }
      next();
    });
  }, handle(async function(req, res) {
    var received = req.files || [];
    var out;
    try {
      out = await kept.keep({ folder: req.body && req.body.folder, comment: req.body && req.body.comment, files: received,
        user: req.user, ImportMeta: config.ImportMeta, service: config.SERVICE_NAME });
    } finally {
      // Gone BEFORE the answer, refused or kept: an upload left behind is a
      // stray file in the tenant's uploads (kept ones were moved already).
      await Promise.all(received.map(function(f) { return fs.promises.rm(f.path, { force: true }).catch(function() {}); }));
    }
    res.status(201).json(out);
  }));
  router.get('/folders', handle(async function(req, res) {
    res.json({ dataArray: kept.listFolders() });
  }));

  /** The uploaded file a body names, checked: in this tenant's uploads, there, and a format we read. */
  function fileOf(body) {
    var given = body && body.filePath;
    if (!given) return { status: 400, error: 'filePath is required' };
    var filePath = imports.uploadedFile(given);
    if (!filePath) return { status: 400, error: 'Invalid filePath' };
    if (!fs.existsSync(filePath)) return { status: 404, error: 'Upload not found — it may have expired. Please upload the file again.' };
    var format = imports.formatOf(filePath);
    if (!format) return { status: 400, error: 'Unsupported file type — use CSV, JSON, Excel (.xlsx/.xls) or Parquet' };
    return { filePath: filePath, format: format };
  }

  async function targetOf(connectionId, dbInfoId, req) {
    if (!connectionId || !dbInfoId) return null;
    return options.resolveTarget(connectionId, dbInfoId, req);
  }

  router.post('/inspect', handle(async function(req, res) {
    var file = fileOf(req.body);
    if (file.error) {
      if (file.status === 400 && req.body && req.body.filePath && /Unsupported/.test(file.error)) {
        await fs.promises.unlink(req.body.filePath).catch(function() {});
      }
      return res.status(file.status).json({ error: file.error });
    }
    async function inspect(watch) {
      var sheets = file.format === 'excel' ? await imports.listSheets(file.filePath) : undefined;
      var found = await imports.inspectFile(file.filePath, file.format, sheets, watch);
      // rows: each part's row count ({ rows, over }), read in the same pass.
      return { format: file.format, sheets: sheets, checks: found.checks, rows: found.rows };
    }
    if (req.body.background !== true) return res.json(await inspect());
    // IN THE BACKGROUND: a CSV of gigabytes takes minutes to read, past any
    // proxy's wait for an answer.
    var runId = runs.start(function(onProgress, signal) {
      return inspect({ onProgress: onProgress, signal: signal });
    }, { userId: (req.user || {}).id, kind: 'check', timeLimitMs: s.timeLimitMs });
    res.status(202).json({ runId: runId });
  }));

  router.post('/check-target', handle(async function(req, res) {
    var b = req.body || {};
    var file = fileOf(b);
    if (file.error) return res.status(file.status).json({ error: file.error });
    if (!b.targetTable) return res.status(400).json({ error: 'targetTable is required' });
    var target = await targetOf(b.connectionId, b.dbInfoId, req);
    if (!target) return res.status(404).json({ error: 'Database not found' });
    res.json(await imports.checkTarget({ filePath: file.filePath, format: file.format, sheet: b.sheet || null,
      dbType: target.dbType, dbConnection: target.dbConnection, targetTable: String(b.targetTable).trim() }));
  }));

  router.post('/commit', handle(async function(req, res) {
    var b = req.body || {};
    var mappings = b.mappings;
    if (!Array.isArray(mappings) || !mappings.length) return res.status(400).json({ error: 'At least one mapping is required' });
    var file = fileOf(b);
    if (file.error) return res.status(file.status).json({ error: file.error });
    var badMode = mappings.filter(function(m) { return m.mode != null && imports.MODES.indexOf(m.mode) === -1; })[0];
    if (badMode) return res.status(400).json({ error: 'mode must be one of ' + imports.MODES.join(', ') });
    if (mappings.some(function(m) { return !m.targetTable || !String(m.targetTable).trim(); })) {
      return res.status(400).json({ error: 'Every mapping needs a targetTable' });
    }
    var target = await targetOf(b.connectionId, b.dbInfoId, req);
    if (!target) return res.status(404).json({ error: 'Database not found' });
    if (typeof options.beforeCommit === 'function') {
      try {
        await options.beforeCommit(req, { filePath: file.filePath, format: file.format, size: fs.statSync(file.filePath).size,
          connectionId: b.connectionId, dbInfoId: b.dbInfoId, mappings: mappings });
      } catch (err) {
        return res.status(err.status || 400).json({ error: err.message, code: err.code || null });
      }
    }
    // ONE IMPORT PER FILE AT A TIME: a second press, or a retry after the
    // browser gave up waiting, would load the same rows twice — and with
    // several processes the second press may land on another one, so the
    // claim is the store's (this process's own set when the store has none).
    var claimName = 'import-file:' + file.filePath;
    var claimed = await store.claim(claimName, Math.ceil(s.timeLimitMs / 1000) + 60);
    if (claimed === false || (claimed === null && inFlight.has(file.filePath))) {
      return res.status(409).json({ error: 'This file is already being imported. Wait for it to finish.' });
    }
    inFlight.add(file.filePath);

    var mt = getMtContext() || {};
    var user = req.user || {};
    var count = mappings.length;
    var runId = runs.start(async function(onProgress, signal) {
      try {
        var results = [];
        for (var i = 0; i < mappings.length; i++) {
          if (signal.aborted) break;
          var m = mappings[i];
          var movementId = crypto.randomBytes(12).toString('hex');
          var outcome = await imports.loadPart({
            filePath: file.filePath, format: file.format, sheet: m.sheet || null,
            dbType: target.dbType, dbConnection: target.dbConnection,
            targetTable: String(m.targetTable).trim(), primaryKeys: m.primaryKeys, mode: m.mode,
            repairPastedRows: Boolean(m.repairPastedRows),
            movementId: movementId, signal: signal,
            onProgress: progressFor(onProgress, i, count, m.sheet),
            mtId1: mt.mtId1, mtId2: mt.mtId2,
            details: {
              connectionId: b.connectionId, dbInfoId: b.dbInfoId,
              // The person's own name for the file — never the stored one, a
              // random id that means nothing to anybody.
              originalFileName: b.originalFileName || null,
              part: m.sheet || null,
              recordCreatedBy: user.id || null,
              // Kept on the record, so history can say who without asking
              // the app's user store.
              recordCreatedByName: user.name || user.email || null
            }
          }, config.metaStore);
          results.push({
            targetTable: String(m.targetTable).trim(),
            sheet: m.sheet || null,
            success: outcome.status === 'success',
            rows: outcome.output ? outcome.output.totalRows : null,
            dropped: outcome.output ? (outcome.output.dropped || 0) : null,
            jobId: movementId,
            recovered: outcome.output && outcome.output.repairedPastedRows ? outcome.output.repairedPastedRows.rows : null,
            error: outcome.error ? outcome.error.message : null
          });
        }
        if (typeof options.afterImport === 'function' && results.some(function(r) { return r.success; })) {
          try {
            await options.afterImport(req, { connectionId: b.connectionId, dbInfoId: b.dbInfoId, results: results });
          } catch (err) {
            console.error('[@xeplr/imports] afterImport failed: ' + (err && err.message));
          }
        }
        return { results: results };
      } finally {
        inFlight.delete(file.filePath);
        await store.release(claimName);
        await fs.promises.unlink(file.filePath).catch(function() {});
      }
    }, { userId: user.id, kind: 'import', timeLimitMs: s.timeLimitMs });
    res.status(202).json({ runId: runId });
  }));

  // From whichever process answers: the run is read from the store, and a
  // stop reaches the process doing the work.
  router.get('/runs/:id', handle(async function(req, res) {
    var run = await runs.view(req.params.id, req.user && req.user.id);
    if (!run) return res.status(404).json({ error: 'No such import run' });
    res.json(run);
  }));

  router.post('/runs/:id/stop', handle(async function(req, res) {
    var who = req.user && req.user.id;
    if (!(await runs.view(req.params.id, who))) return res.status(404).json({ error: 'No such import run' });
    res.json({ stopped: await runs.stop(req.params.id, who, 'Stopped') });
  }));

  router.get('/targets', handle(async function(req, res) {
    res.json({ dataArray: (await options.listTargets(req)) || [] });
  }));

  /** One import record of this app, through the tenant filter — another company's is simply not found. */
  async function jobOf(id) {
    return config.ImportMeta.query().where('service', config.SERVICE_NAME).findById(id);
  }

  router.get('/history', handle(async function(req, res) {
    var jobs = await config.ImportMeta.query().where('service', config.SERVICE_NAME).orderBy('started_at', 'desc').limit(200);
    var targets = (await options.listTargets(req)) || [];
    var labels = {};
    targets.forEach(function(t) {
      (t.databases || []).forEach(function(d) { labels[t.connectionId + '\u0000' + d.id] = [t.label, d.label].filter(Boolean).join(' / '); });
    });
    var unnamed = jobs.map(function(j) { var d = j.details || {}; return !d.recordCreatedByName && d.recordCreatedBy; }).filter(Boolean);
    var names = unnamed.length && options.userNames ? (await options.userNames(Array.from(new Set(unnamed)))) || {} : {};
    res.json({ dataArray: jobs.map(function(job) {
      var d = job.details || {};
      if (d.kind === 'files') {
        // Files kept as they are: the comment names it, the folder is where they went.
        return {
          id: job.id, kind: 'files', originalFileName: d.comment || d.originalFileName, part: null,
          targetTable: d.folder, destination: 'Folder · ' + String(d.folder || '').split('/').join(' / '),
          folder: d.folder, comment: d.comment || null, fileCount: d.fileCount == null ? null : Number(d.fileCount), bytes: d.bytes == null ? null : Number(d.bytes),
          status: job.status, mode: null, totalRows: null, rowsLoaded: null, rowsDropped: null, errorMessage: null,
          createdByName: d.recordCreatedByName || names[d.recordCreatedBy] || null, startedAt: job.started_at
        };
      }
      return {
        id: job.id,
        originalFileName: d.originalFileName,
        part: d.part,
        targetTable: job.target_table,
        destination: labels[d.connectionId + '\u0000' + d.dbInfoId] || null,
        status: job.status,
        mode: imports.modeOf(job),
        // Kept by the versions plug-in: Roll back puts the old rows back.
        versioned: imports.versionedOf(job),
        totalRows: job.total_rows == null ? null : Number(job.total_rows),
        rowsLoaded: job.completed == null ? null : Number(job.completed),
        rowsDropped: job.dropped == null ? null : Number(job.dropped),
        errorMessage: job.error,
        createdByName: d.recordCreatedByName || names[d.recordCreatedBy] || null,
        startedAt: job.started_at
      };
    }) });
  }));

  /** A record and the database it loaded into, or { status, error }. */
  async function jobAndTarget(req) {
    var job = await jobOf(req.params.id);
    if (!job) return { status: 404, error: 'Import not found' };
    var d = job.details || {};
    var target = await targetOf(d.connectionId, d.dbInfoId, req);
    if (!target) return { status: 404, error: 'The database this import loaded into is no longer available' };
    return { job: job, target: target };
  }

  async function droppedOf(req, limit) {
    var got = await jobAndTarget(req);
    if (got.error) return got;
    got.found = await imports.droppedRows({
      dbType: got.target.dbType, dbConnection: got.target.dbConnection,
      targetTable: got.job.target_table, movementId: got.job.id, columns: got.job.columns, limit: limit
    });
    return got;
  }

  router.get('/history/:id/dropped', handle(async function(req, res) {
    var got = await droppedOf(req);
    if (got.error) return res.status(got.status).json({ error: got.error });
    res.json({ columns: got.found.columns, rows: got.found.rows, total: got.found.total, dropped: Number(got.job.dropped || 0) });
  }));

  router.get('/history/:id/dropped/file', handle(async function(req, res) {
    var got = await droppedOf(req, imports.DROPPED_FILE_ROWS);
    if (got.error) return res.status(got.status).json({ error: got.error });
    if (!got.found.rows.length) return res.status(404).json({ error: 'No dropped rows were kept for this import' });
    var d = got.job.details || {};
    var base = String(d.originalFileName || got.job.target_table).replace(/\.[^.]+$/, '');
    var name = (base + ' - dropped rows').replace(/[\\/:*?"<>|\u0000-\u001F]+/g, ' ').trim().slice(0, 120) + '.xlsx';
    // In the tenant's own temporary folder — these are customer rows too —
    // and gone once sent. No leading dot in the name: Express will not send a
    // file under one.
    var dir = fs.mkdtempSync(path.join(dataDir.scratch(), 'dropped-'));
    try {
      var filePath = await imports.droppedRowsFile(got.found, path.join(dir, name));
      // With a callback Express leaves a failed send to us — answer it, or
      // the request hangs.
      res.download(filePath, name, function(err) {
        fs.rm(dir, { recursive: true, force: true }, function() {});
        if (err && !res.headersSent) res.status(500).json({ error: 'The file could not be sent: ' + err.message });
      });
    } catch (err) {
      fs.rm(dir, { recursive: true, force: true }, function() {});
      throw err;
    }
  }));

  router.post('/history/:id/rollback', handle(async function(req, res) {
    var job = await jobOf(req.params.id);
    if (!job) return res.status(404).json({ error: 'Import not found' });
    if (job.status !== 'completed') return res.status(400).json({ error: 'Only a completed import can be rolled back' });
    if ((job.details || {}).kind === 'files') return res.status(400).json({ error: 'Kept files were loaded into nothing, so there is nothing to roll back.' });
    // Kept by the versions plug-in: its rollback puts back what the import
    // overwrote, so neither refusal below applies.
    var kept = imports.versionedOf(job);
    if (!kept && imports.modeOf(job) === 'replace') {
      return res.status(400).json({ error: 'This import replaced the table\'s rows, and the rows it replaced are gone — ' +
        'deleting the new ones would leave the table empty, not as it was. Import the earlier data again to restore it.' });
    }
    if (!kept && job.primary_keys && job.primary_keys.length) {
      return res.status(400).json({ error: 'This import used upsert (matched on ' + job.primary_keys.join(', ') + ') — rollback is ' +
        'disabled because it may have only updated rows that already existed, not created them.' });
    }
    var got = await jobAndTarget(req);
    if (got.error) return res.status(got.status).json({ error: got.error });
    var result = await imports.rollback({ movementId: job.id, dbType: got.target.dbType, dbConnection: got.target.dbConnection,
      targetTable: job.target_table }, config.metaStore);
    // restored: how many rows it had overwritten were put back (a kept load only).
    res.json({ success: true, mainDeleted: result.mainDeleted, errorDeleted: result.errorDeleted,
      restored: typeof result.restored === 'number' ? result.restored : 0 });
  }));

  router.post('/history/:id/delete', handle(async function(req, res) {
    var job = await jobOf(req.params.id);
    if (!job) return res.status(404).json({ error: 'Import not found' });
    await config.ImportMeta.query().findById(job.id).patch({ isActive: false });
    res.json({ success: true });
  }));

  return router;
}

/** Which part of how many, with the uploader's own row counts. */
function progressFor(onProgress, index, count, sheet) {
  return function(p) {
    onProgress(Object.assign({}, p, { mapping: index + 1, mappings: count, sheet: sheet || null }));
  };
}

/** An async route whose failure answers 500 (or the error's own status) with its message. */
function handle(fn) {
  return function(req, res) {
    Promise.resolve(fn(req, res)).catch(function(err) {
      if (!res.headersSent) res.status(err.status || 500).json({ error: err.message });
    });
  };
}

module.exports = createRouter;
