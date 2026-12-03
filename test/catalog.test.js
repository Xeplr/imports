// The catalog is exactly what the router serves: every route lib/router.js
// answers is in lib/catalog.js with a declared group, and nothing in the
// catalog is a route that does not exist. Listed from the REAL router with
// @xeplr/auth's catalogCheck, never a hand-kept list. Under the '/imports'
// mount the names are the very rows migrations-auth/ already ships, so an app
// running both gets no duplicates. Needs no database.
var test = require('node:test');
var assert = require('node:assert/strict');
var fs = require('fs');
var path = require('path');
var express = require('express');
var check = require('@xeplr/auth').catalogCheck;

check.recordRoutes(express);   // before the router is built
var createRouter = require('../lib/router');
var catalog = require('../lib/catalog');
var imports = require('../index');

function served() {
  var app = express();
  // config: only its ready() is called per request, and no request is made —
  // the router is built to be listed, so no xeplr_configs is opened.
  app.use(createRouter({
    resolveTarget: async function() { return null; },
    listTargets: async function() { return []; },
    config: { ready: async function() {} }
  }));
  var listed = check.listRoutes(app);
  assert.deepEqual(listed.unknown || [], [], 'every router was built after recordRoutes');
  return listed.routes.map(function(r) { return r.method.toUpperCase() + ' ' + r.path; }).sort();
}

test('every route the router serves is in the catalog, and nothing else', function() {
  var inCatalog = catalog.routes.map(function(r) { return r.method + ' ' + r.path; }).sort();
  assert.deepEqual(inCatalog, served());
});

test('every route names a group the catalog declares; menus too', function() {
  var groups = new Set(catalog.groups);
  catalog.routes.concat(catalog.menus).forEach(function(r) {
    assert.ok(r.public || groups.has(r.group), (r.path || r.name) + ' → ' + r.group);
  });
  assert.equal(catalog.source, require('../package.json').name);
});

test('under /imports the names and groups are the rows migrations-auth ships', function() {
  var dir = imports.authMigrationsDir;
  var shipped = [];
  fs.readdirSync(dir).filter(function(f) { return f.endsWith('.sql'); }).forEach(function(f) {
    var sql = fs.readFileSync(path.join(dir, f), 'utf8');
    var re = /\('((?:GET|POST|PUT|PATCH|DELETE) \/[^']*)',\s*'([^']+)'\)/g;
    var m;
    while ((m = re.exec(sql))) shipped.push(m[1] + ' ' + m[2]);
  });
  var registered = catalog.routes.map(function(r) {
    return r.method + ' /imports' + r.path + ' ' + r.group;
  });
  assert.deepEqual(registered.sort(), shipped.sort());
});

test('the package exports it beside router()', function() {
  assert.equal(imports.catalog, catalog);
});
