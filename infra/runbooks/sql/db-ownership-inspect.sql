-- Catalog-only: who owns what, role memberships, and whether the session role can SET ROLE to the
-- object owner. Reads pg_catalog metadata and calls pg_has_role/has_*_privilege (no state change).
-- Never touches application rows.

\echo '== session'
SELECT current_user, session_user, current_database(), version();

\echo '== ziyarati_* roles: attributes'
SELECT rolname, rolsuper, rolcreaterole, rolcreatedb, rolinherit, rolbypassrls, rolcanlogin, rolconnlimit
FROM pg_roles WHERE rolname ~ '^ziyarati_' ORDER BY 1;

\echo '== memberships involving ziyarati_* (role <- member, with options)'
SELECT r.rolname AS role, m.rolname AS member, g.rolname AS grantor, am.admin_option, am.inherit_option, am.set_option
FROM pg_auth_members am
JOIN pg_roles r ON r.oid = am.roleid
JOIN pg_roles m ON m.oid = am.member
JOIN pg_roles g ON g.oid = am.grantor
WHERE r.rolname ~ '^ziyarati_' OR m.rolname ~ '^ziyarati_'
ORDER BY 1, 2;

\echo '== can ziyarati_admin act as ziyarati_app?'
SELECT pg_has_role('ziyarati_admin', 'ziyarati_app', 'MEMBER') AS is_member,
       pg_has_role('ziyarati_admin', 'ziyarati_app', 'USAGE')  AS inherits,
       pg_has_role('ziyarati_admin', 'ziyarati_app', 'SET')    AS can_set_role;

\echo '== database and schema owners and ACLs'
SELECT d.datname, pg_get_userbyid(d.datdba) AS owner, d.datacl FROM pg_database d WHERE d.datname = current_database();
SELECT n.nspname, pg_get_userbyid(n.nspowner) AS owner, n.nspacl FROM pg_namespace n WHERE n.nspname = 'public';

\echo '== owners of relations in public'
SELECT pg_get_userbyid(c.relowner) AS owner, c.relkind, count(*) AS n
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
GROUP BY 1, 2 ORDER BY 1, 2;

\echo '== tables in public where each role could GRANT SELECT (owner or grant option)'
SELECT r.rolname,
       count(*) FILTER (WHERE has_table_privilege(r.rolname, c.oid, 'SELECT WITH GRANT OPTION')) AS can_grant_select,
       count(*) AS tables
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
CROSS JOIN (SELECT rolname FROM pg_roles WHERE rolname IN ('ziyarati_admin', 'ziyarati_app')) r
WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
GROUP BY 1 ORDER BY 1;

\echo '== existing default privileges, event triggers, existing read-only role'
SELECT pg_get_userbyid(defaclrole) AS for_role, defaclobjtype, defaclacl FROM pg_default_acl;
SELECT count(*) AS event_triggers FROM pg_event_trigger;
SELECT count(*) AS readonly_role_exists FROM pg_roles WHERE rolname = 'ziyarati_readonly';
