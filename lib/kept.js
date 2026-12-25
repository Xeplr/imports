// KEPT FILES — files uploaded to be kept as they are, in a folder of the
// company's own area, loaded into nothing: photos, PDFs, drawings. Other
// features read them from there (BI's image labelling reads a folder of
// photos). No HTTP here; lib/router.js serves POST /keep and GET /folders.
//
//   <tenant folder>/files/<folder>/<file>     (@xeplr/actions dataDir, XEPLR_DATA_DIR)
//
// A folder is one to three names joined by "/" ("Furniture/2026-12"), each of
// letters, digits, spaces, "-", "_" and ".", never "." or ".." alone: it is
// always inside files/, whatever is typed. A file keeps its own name; one
// that is already there gets " (2)", " (3)"… rather than replacing it.
//
// Each upload is one row of the import history (import_meta, through the
// app's ImportMeta model), marked details.kind = 'files', with the folder,
// the person's comment and how many files: the Upload page lists it beside
// the imports with nothing new to read.

var fs = require('fs');
var path = require('path');
var crypto = require('crypto');
var { dataDir } = require('@xeplr/actions');

var ROOT = 'files';
var SEGMENT = /^[A-Za-z0-9 _.\-]{1,80}$/;
var MAX_DEPTH = 3;
var COMMENT_MAX = 500;

function refuse(message) { return Object.assign(new Error(message), { status: 400 }); }

/** The kept-files folder of the requesting tenant (made if missing). */
function keptRoot() {
  var dir = dataDir.resolve(ROOT, 'The kept files');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** "Furniture / 2026-12" → "Furniture/2026-12", or a refusal saying what is wrong. */
function folderName(given) {
  var parts = String(given || '').split('/').map(function(p) { return p.trim(); }).filter(Boolean);
  if (!parts.length) throw refuse('Name the folder the files go in.');
  if (parts.length > MAX_DEPTH) throw refuse('A folder is at most ' + MAX_DEPTH + ' levels deep ("Furniture / 2026-12").');
  parts.forEach(function(p) {
    if (!SEGMENT.test(p) || p === '.' || p === '..') throw refuse('"' + p + '" cannot be part of a folder name: use letters, digits, spaces, - _ and .');
  });
  return parts.join('/');
}

/** A folder's absolute path, inside this tenant's files/. */
function folderPath(given) {
  var name = folderName(given);
  var root = keptRoot();
  var abs = path.join(root, name);
  if (abs.indexOf(root + path.sep) !== 0) throw refuse('That folder is not allowed.');
  return abs;
}

/** A file name with nothing that leaves the folder; a clash gets " (2)", " (3)"… */
function placeIn(dir, original) {
  var base = path.basename(String(original || 'file')).replace(/[\\/\0]/g, '_').trim() || 'file';
  if (base === '.' || base === '..') base = 'file';
  var ext = path.extname(base);
  var stem = base.slice(0, base.length - ext.length) || 'file';
  var name = base;
  for (var n = 2; fs.existsSync(path.join(dir, name)); n++) name = stem + ' (' + n + ')' + ext;
  return path.join(dir, name);
}

/** Every kept folder of this tenant, with how many files and bytes it holds (sub-folders counted in their own row). */
function listFolders() {
  var root = keptRoot();
  var out = [];
  (function walk(dir, rel, depth) {
    var files = 0, bytes = 0;
    fs.readdirSync(dir, { withFileTypes: true }).forEach(function(d) {
      var abs = path.join(dir, d.name);
      if (d.isDirectory()) { if (depth < MAX_DEPTH) walk(abs, rel ? rel + '/' + d.name : d.name, depth + 1); }
      else if (d.isFile()) { files++; bytes += fs.statSync(abs).size; }
    });
    if (rel) out.push({ folder: rel, files: files, bytes: bytes });
  })(root, '', 0);
  return out.sort(function(a, b) { return a.folder.localeCompare(b.folder); });
}

/** The files of one kept folder (not its sub-folders): [{ name, path (absolute), size, modified }]. */
function filesIn(given) {
  var dir = folderPath(given);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).filter(function(d) { return d.isFile(); }).map(function(d) {
    var abs = path.join(dir, d.name);
    var st = fs.statSync(abs);
    return { name: d.name, path: abs, size: st.size, modified: st.mtime.toISOString() };
  }).sort(function(a, b) { return a.name.localeCompare(b.name); });
}

/**
 * Keep uploaded files: each moved from where the upload left it into the
 * folder, and one history row for the upload.
 * @param {object} o  { folder, comment, files: [{ path, originalname, size }], user, ImportMeta, service }
 * @returns {Promise<{ id, folder, files, bytes, names }>}
 */
async function keep(o) {
  var files = o.files || [];
  if (!files.length) throw refuse('Choose the files to keep.');
  var name = folderName(o.folder);
  var dir = folderPath(name);
  var comment = String(o.comment || '').trim().slice(0, COMMENT_MAX);
  fs.mkdirSync(dir, { recursive: true });
  var names = [];
  var bytes = 0;
  files.forEach(function(f) {
    var dest = placeIn(dir, f.originalname);
    try { fs.renameSync(f.path, dest); }
    catch (e) { fs.copyFileSync(f.path, dest); fs.rmSync(f.path, { force: true }); }
    names.push(path.basename(dest));
    bytes += fs.statSync(dest).size;
  });
  var user = o.user || {};
  var now = new Date().toISOString();
  var id = crypto.randomBytes(12).toString('hex');
  await o.ImportMeta.query().insert({
    id: id, service: o.service, status: 'completed', target_table: name,
    total_rows: names.length, completed: names.length, dropped: 0, started_at: now, ended_at: now,
    details: {
      kind: 'files', folder: name, comment: comment || null, fileCount: names.length, bytes: bytes,
      originalFileName: comment || names[0],
      recordCreatedBy: user.id || null, recordCreatedByName: user.name || user.email || null
    }
  });
  return { id: id, folder: name, files: names.length, bytes: bytes, names: names };
}

module.exports = { keptRoot: keptRoot, folderName: folderName, folderPath: folderPath, listFolders: listFolders, filesIn: filesIn, keep: keep, placeIn: placeIn };
