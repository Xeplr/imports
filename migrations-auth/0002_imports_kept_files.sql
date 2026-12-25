-- 0002_imports_kept_files.sql
-- KEEP THE FILES (lib/kept.js): files uploaded to be kept as they are in a
-- folder, loaded into nothing, and the list of those folders.
--   imports:create  POST /imports/keep
--   imports:view    GET  /imports/folders
-- Mapped like the rest of this package: Super Admin and CompanyAdmin (an app
-- grants imports:* to its other roles in its own migrations).

INSERT INTO "apis" (id, name, "apiGroup", "isPublic", "isActive", "mtId1", "recordCreatedDate", "recordModifiedDate")
SELECT encode(gen_random_bytes(12), 'hex'), v.name, v.grp, false, true, '*', now(), now()
FROM (VALUES
  ('POST /imports/keep', 'imports:create'),
  ('GET /imports/folders', 'imports:view')
) AS v(name, grp)
WHERE NOT EXISTS (SELECT 1 FROM "apis" a WHERE a.name = v.name AND a."apiGroup" = v.grp);

INSERT INTO "apisRolesMapping" (id, "roleId", "apiId", "isActive", "mtId1", "recordCreatedDate", "recordModifiedDate")
SELECT encode(gen_random_bytes(12), 'hex'), r.id, a.id, true, '*', now(), now()
FROM "roles" r CROSS JOIN "apis" a
WHERE r.name IN ('Super Admin', 'CompanyAdmin')
  AND (a.name = 'POST /imports/keep' OR a.name = 'GET /imports/folders')
  AND NOT EXISTS (SELECT 1 FROM "apisRolesMapping" m WHERE m."roleId" = r.id AND m."apiId" = a.id);
