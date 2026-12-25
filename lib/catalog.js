// What the imports router serves, by group — for the app that mounts it.
//
// The app mounts `router()` and this list together (@xeplr/base-apis 3.3:
// `routes: { '/imports': { router: imports.router(opts), catalog: imports.catalog } }`),
// and base-apis registers each route with the app's auth, with the app's
// prefix in front. Auth adds the rows it lacks, mapped to Super Admin only;
// the app grants these groups to its roles (its migrations-auth/, or the
// Access Matrix).
//
// Paths are relative to the router. Under '/imports' they are exactly the
// names migrations-auth/0001_imports_access.sql already ships, so an app that
// runs both gets no duplicate rows.
//
// Every route lib/router.js serves is here, and nothing else:
// test/catalog.test.js lists the real router and fails when they differ.
//
//   imports:view    see past imports, their dropped rows, a run's progress, the databases, the kept folders
//   imports:create  upload, inspect, check against a table, import, stop one's own import, keep files
//   imports:edit    roll an import back, delete its record
module.exports = {
  source: '@xeplr/imports',
  groups: ['imports:view', 'imports:create', 'imports:edit'],
  routes: [
    { method: 'POST', path: '/files',                     group: 'imports:create' },
    { method: 'POST', path: '/inspect',                   group: 'imports:create' },
    { method: 'POST', path: '/check-target',              group: 'imports:create' },
    { method: 'POST', path: '/commit',                    group: 'imports:create' },
    { method: 'POST', path: '/runs/:id/stop',             group: 'imports:create' },
    { method: 'GET',  path: '/runs/:id',                  group: 'imports:view' },
    { method: 'GET',  path: '/targets',                   group: 'imports:view' },
    { method: 'GET',  path: '/history',                   group: 'imports:view' },
    { method: 'GET',  path: '/history/:id/dropped',       group: 'imports:view' },
    { method: 'GET',  path: '/history/:id/dropped/file',  group: 'imports:view' },
    { method: 'POST', path: '/history/:id/rollback',      group: 'imports:edit' },
    { method: 'POST', path: '/history/:id/delete',        group: 'imports:edit' },
    { method: 'POST', path: '/keep',                      group: 'imports:create' },
    { method: 'GET',  path: '/folders',                   group: 'imports:view' }
  ],
  // The screen is the app's own (ImportsPage in @xeplr/ui-utils, under the
  // app's menu name); this package ships no menu rows.
  menus: []
};
