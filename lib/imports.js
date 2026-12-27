// WHAT AN IMPORT DOES, apart from HTTP: what a file holds, how it compares
// with the table it names, loading it, and reading back what it refused.
// Every step is @xeplr/actions — this file only puts them in order. The
// routes (router.js) call these; nothing here knows about a request.

var fs = require('fs');
var path = require('path');
var { runAction, builtins, formats, uploader, drivers, dataDir } = require('@xeplr/actions');

// Parquet: typed columns, read through DuckDB (@xeplr/actions 2.2.7+), so a
// number stays a number and a date a date in the table it goes into.
var EXT_TO_FORMAT = { '.csv': 'csv', '.json': 'json', '.xlsx': 'excel', '.xls': 'excel', '.parquet': 'parquet' };

// Rows the dropped-rows view shows at once, and the most a download carries
// (Excel's own limit — past it the sheet would be cut anyway).
var DROPPED_VIEW_ROWS = 1000;
var DROPPED_FILE_ROWS = 1048575;

/**
 * WHERE AN UPLOAD IS STAGED: `uploads/` in the folder of the tenant the
 * request is for (@xeplr/actions' dataDir, under XEPLR_DATA_DIR). Asked per
 * request — never a folder fixed at startup, which would put every company's
 * files side by side. Made if missing.
 */
function uploadDir() {
  var dir = dataDir.resolve(UPLOADS, 'The upload folder');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

var UPLOADS = 'uploads';

/** How big an upload may be and how long an import may run, from the environment. */
function settings() {
  return {
    // Client exports run to a few hundred MB (a 773k-row ERP CSV is 270 MB);
    // the file goes to disk and is streamed, so the size costs disk, not memory.
    maxUploadMb: Number(process.env.UPLOAD_MAX_MB) || 500,
    timeLimitMs: (Number(process.env.IMPORT_TIME_LIMIT_MINUTES) || 60) * 60 * 1000
  };
}

function formatOf(filename) {
  return EXT_TO_FORMAT[path.extname(filename).toLowerCase()] || null;
}

/**
 * A filePath comes from the client, relaying what the upload answered — so
 * only one inside THIS tenant's upload folder is accepted: never a file
 * elsewhere on the server, and never another company's upload. The real
 * path (../ and links followed), or null.
 */
function uploadedFile(filePath) {
  var dir = uploadDir();
  var real;
  try { real = dataDir.resolve(String(filePath || ''), 'The uploaded file'); } catch (e) { return null; }
  return real.indexOf(dir + path.sep) === 0 ? real : null;
}

function listSheets(filePath) {
  return formats.getFormat('excel').listSheets(filePath);
}

/**
 * What is wrong with the file before anything is loaded — today, rows a paste
 * folded into one cell (see @xeplr/actions formats/pastedRows.js), with the
 * fix offered as a choice. Per sheet for Excel, once ('') for a CSV.
 * Reads every row: `watch` ({ onProgress, signal }) hears how far, and stops it.
 *
 * A part with more than CHECK_MAX_ROWS rows is NOT checked: checking only its
 * start would say nothing about the rest, so it is skipped (a CSV's rows are
 * estimated from its first MB, nothing more read) and says so — a note, with
 * no fix to choose.
 *
 * @returns {{ [part]: [{ key, message, fixLabel, examples }] }}
 */
// Past this many rows the pasted-rows check is skipped (see inspectChecks).
var CHECK_MAX_ROWS = 1000000;

async function inspectChecks(filePath, format, sheets, watch) {
  return (await inspectFile(filePath, format, sheets, watch)).checks;
}

/**
 * The check, and how many rows each part has — read in the same pass, so a
 * file whose rows cannot be read says so before anything is imported.
 *
 * @returns {{ checks: { [part]: [...] }, rows: { [part]: { rows: number|null, over: number|null } } }}
 *   `rows` null with `over` set: more than CHECK_MAX_ROWS rows, counted no further.
 */
async function inspectFile(filePath, format, sheets, watch) {
  var checks = {};
  var rows = {};
  watch = watch || {};
  if (format !== 'excel' && format !== 'csv') {
    rows[''] = await countRows(format, filePath, watch);
    return { checks: checks, rows: rows };
  }
  var parts = format === 'excel' ? (sheets || []) : [null];
  for (var i = 0; i < parts.length; i++) {
    var opts = parts[i] ? { sheet: parts[i], examples: 3, maxRows: CHECK_MAX_ROWS } : { examples: 3, maxRows: CHECK_MAX_ROWS };
    if (watch.signal) opts.signal = watch.signal;
    // The scan counts every row it reads and says the total last; kept here
    // as the part's row count.
    var seen = { rowsRead: null };
    opts.onProgress = counted(seen, watch.onProgress ? partProgress(watch.onProgress, i, parts.length, parts[i]) : null);
    var found = await formats.scanPastedRows(format, filePath, opts);
    rows[parts[i] == null ? '' : parts[i]] = found.tooMany
      ? { rows: null, over: CHECK_MAX_ROWS }
      : { rows: seen.rowsRead == null ? 0 : seen.rowsRead, over: null };
    if (found.tooMany) {
      checks[parts[i] == null ? '' : parts[i]] = [{
        key: 'notChecked',
        message: 'Not checked for rows pasted into one cell: ' + (parts[i] ? 'this sheet has' : 'the file has') + ' more than ' +
          CHECK_MAX_ROWS.toLocaleString('en-US') + ' rows.',
        examples: []
      }];
      continue;
    }
    if (!found.cells) continue;
    checks[parts[i] == null ? '' : parts[i]] = [{
      key: 'pastedRows',
      message: plural(found.rows, 'row') + (found.rows === 1 ? ' was' : ' were') + ' pasted into ' + plural(found.cells, 'cell') +
        ' — they exist nowhere else in the file. This happens when data copied out of another system is pasted into Excel and a value starts with a quote mark (an inch mark).',
      fixLabel: 'Recover them as ' + plural(found.rows, 'separate row'),
      examples: found.examples.map(function(e) {
        return 'Row ' + e.row + ', ' + e.column + ': holds ' + plural(e.rows, 'more row') + ' — begins with ' + e.first;
      })
    }];
  }
  return { checks: checks, rows: rows };
}

/** onProgress that also remembers the last rowsRead in `seen`, then hands on. */
function counted(seen, onProgress) {
  return function(p) {
    if (p && p.rowsRead != null) seen.rowsRead = p.rowsRead;
    if (onProgress) onProgress(p);
  };
}

/**
 * A JSON or Parquet file's rows, read and counted (they get no pasted-rows
 * check). Stops past CHECK_MAX_ROWS ({ rows: null, over }) and when the
 * check is stopped; says how far about once a second.
 */
async function countRows(format, filePath, watch) {
  var reader = formats.getFormat(format);
  var rows = reader.inputMode === 'path' ? reader.parsePath(filePath, {}) : reader.parseStream(fs.createReadStream(filePath), {});
  var n = 0;
  var said = Date.now();
  var say = function() { if (watch.onProgress) watch.onProgress({ phase: 'checking', part: 1, parts: 1, sheet: null, rowsRead: n, bytesRead: null, bytes: null }); };
  var iterator = rows[Symbol.asyncIterator]();
  try {
    while (true) {
      if (watch.signal && watch.signal.aborted) { var e = new Error('Stopped'); e.code = 'ABORTED'; throw e; }
      var next = await iterator.next();
      if (next.done) break;
      n++;
      if (n > CHECK_MAX_ROWS) return { rows: null, over: CHECK_MAX_ROWS };
      if (Date.now() - said > 1000) { said = Date.now(); say(); }
    }
  } finally {
    if (typeof iterator.return === 'function') await iterator.return();
  }
  say();
  return { rows: n, over: null };
}

/** The scan's own progress, said as the check's: which sheet of how many, and how far through it. */
function partProgress(onProgress, index, count, sheet) {
  return function(p) {
    onProgress(Object.assign({ phase: 'checking', part: index + 1, parts: count, sheet: sheet || null }, p));
  };
}

/**
 * One part of a file against the table it names — said before loading: does
 * the table exist, which file columns does it lack (the import would be
 * refused), which of its columns does the file lack (left empty, or every row
 * refused when required).
 *
 * @returns {Promise<{ exists, matched, extra, missing: [{ name, required }] }>}
 */
async function checkTarget(opts) {
  var columns = await formats.columnsOf(opts.format, opts.filePath, opts.sheet ? { sheet: opts.sheet } : {});
  return uploader.compareToTable({
    driver: drivers.db.getDriver(opts.dbType),
    connection: opts.dbConnection,
    targetTable: opts.targetTable,
    columns: columns
  });
}

/**
 * Load one part of a file into one table: the file-upload action, which
 * records the import (import_meta) before writing a row. Never throws — the
 * caller reports each part's outcome without stopping the others.
 */
async function loadPart(opts, metaStore) {
  var outcome = await runAction(builtins.fileUpload, {
    sourceType: 'local',
    sourcePath: opts.filePath,
    format: opts.format,
    formatConfig: Object.assign(opts.sheet ? { sheet: opts.sheet } : {}, opts.repairPastedRows ? { repairPastedRows: true } : {}),
    dbType: opts.dbType,
    dbConnection: opts.dbConnection,
    targetTable: opts.targetTable,
    primaryKeys: opts.primaryKeys,
    mode: opts.mode || undefined,
    movementId: opts.movementId
  }, {
    system: { mtId1: opts.mtId1, mtId2: opts.mtId2, details: opts.details, onProgress: opts.onProgress || null, signal: opts.signal || null },
    metaStore: metaStore
  });
  // An action that failed before its own ending was recorded would leave the
  // import 'running' forever. recordEnd is an upsert, so this is harmless when
  // the uploader already closed it.
  if (outcome.status !== 'success') {
    await metaStore.recordEnd(opts.movementId, {
      status: 'failed',
      error: outcome.error && outcome.error.message,
      targetTable: opts.targetTable, connectionKey: opts.targetTable, dbType: opts.dbType,
      mtId1: opts.mtId1, mtId2: opts.mtId2, details: opts.details
    });
  }
  return outcome;
}

/** Undo an import: every row it loaded, and its refused rows. See uploader.rollback for what it refuses. */
function rollback(opts, metaStore) {
  return uploader.rollback({
    movementId: opts.movementId,
    driver: drivers.db.getDriver(opts.dbType),
    connection: opts.dbConnection,
    targetTable: opts.targetTable,
    metaStore: metaStore
  });
}

/**
 * The rows an import dropped — refused by the database — from
 * `<table>_import_errors`, in the file's column order (`columns`, the
 * import's own record). An import made before refused rows were kept has
 * only its count: total 0.
 *
 * @returns {Promise<{ columns: string[], rows: [{ rowNum, reason, values }], total }>}
 */
async function droppedRows(opts) {
  var driver = drivers.db.getDriver(opts.dbType);
  var pool = await driver.connect(opts.dbConnection);
  try {
    var errTable = opts.targetTable + '_import_errors';
    var columns = (opts.columns || []).map(function(c) { return typeof c === 'string' ? c : c.name; })
      .filter(function(n) { return n && n.indexOf('__xeplr_') !== 0; });
    var schema = await driver.getTableSchema(pool, errTable);
    if (!schema || !schema.length) return { columns: columns, rows: [], total: 0 };

    var mark = require('@xeplr/actions/lib/drivers/db/procedure').placeholders(opts.dbType)(0);
    var t = driver.quoteIdent(errTable);
    var counted = await driver.query(pool, 'SELECT COUNT(*) AS n FROM ' + t + ' WHERE movement_id = ' + mark, [opts.movementId]);
    var total = Number(counted.rows[0].n || counted.rows[0].N || 0);

    var limit = Math.max(1, Math.min(Number(opts.limit) || DROPPED_VIEW_ROWS, DROPPED_FILE_ROWS));
    var top = opts.dbType === 'mssql' ? 'TOP (' + limit + ') ' : '';
    var tail = opts.dbType === 'mssql' ? '' : ' LIMIT ' + limit;
    var found = await driver.query(pool, 'SELECT ' + top + 'row_num, error_description, raw_row FROM ' + t +
      ' WHERE movement_id = ' + mark + ' ORDER BY row_num' + tail, [opts.movementId]);

    var rows = found.rows.map(function(r) {
      var values = r.raw_row;
      if (typeof values === 'string') { try { values = JSON.parse(values); } catch (_) { values = {}; } }
      values = values || {};
      // A value the import's record does not name is shown, not lost.
      Object.keys(values).forEach(function(k) { if (columns.indexOf(k) === -1) columns.push(k); });
      return { rowNum: r.row_num == null ? null : Number(r.row_num), reason: r.error_description || '', values: values };
    });
    return { columns: columns, rows: rows, total: total };
  } finally {
    await driver.close(pool);
  }
}

/**
 * droppedRows' answer as an .xlsx: the file's columns only, header in row 1,
 * no title — the shape an import reads, so the rows go back in once fixed.
 * The reason is not a column: it would be refused on the way back in.
 */
async function droppedRowsFile(found, outputPath) {
  var result = await runAction(builtins.exportTable, {
    format: 'xlsx',
    document: { columns: found.columns.map(function(c) { return { header: c }; }) },
    rows: found.rows.map(function(r) {
      return { values: found.columns.map(function(c) { return r.values[c] == null ? null : r.values[c]; }) };
    }),
    outputPath: outputPath
  });
  if (result.status !== 'success') throw new Error((result.error && result.error.message) || 'The file could not be written');
  return result.output.filePath;
}

/** How an import went in — 'new' | 'append' | 'replace', or null for one from before modes. */
function modeOf(job) {
  var meta = job && job.meta;
  if (typeof meta === 'string') { try { meta = JSON.parse(meta); } catch (e) { meta = null; } }
  return (meta && meta.mode) || null;
}

/**
 * Whether the versions plug-in kept what this import overwrote (actions'
 * uploader records `versioned` in its meta). Then its rollback puts the old
 * rows back, so a Replace can be rolled back too.
 */
function versionedOf(job) {
  var meta = job && job.meta;
  if (typeof meta === 'string') { try { meta = JSON.parse(meta); } catch (e) { meta = null; } }
  return Boolean(meta && meta.versioned);
}

function plural(n, word) {
  return n + ' ' + word + (n === 1 ? '' : 's');
}

module.exports = {
  MODES: uploader.MODES,
  DROPPED_FILE_ROWS: DROPPED_FILE_ROWS,
  settings: settings,
  uploadDir: uploadDir,
  formatOf: formatOf,
  uploadedFile: uploadedFile,
  listSheets: listSheets,
  inspectChecks: inspectChecks,
  inspectFile: inspectFile,
  CHECK_MAX_ROWS: CHECK_MAX_ROWS,
  checkTarget: checkTarget,
  loadPart: loadPart,
  rollback: rollback,
  droppedRows: droppedRows,
  droppedRowsFile: droppedRowsFile,
  modeOf: modeOf,
  versionedOf: versionedOf
};
