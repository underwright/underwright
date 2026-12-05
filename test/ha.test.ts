import { describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { HaController, isFenced, epochOf, roleName, roleUrl, migrateHa } from '../src/ha.js';
import { PgStore } from '../src/pstore.js';

describe('ha fencing helpers', () => {
  it('fences missing or mismatched epochs', () => {
    expect(isFenced(null, 1)).toBe(true);
    expect(isFenced(1, 2)).toBe(true);
    expect(isFenced(2, 2)).toBe(false);
    expect(epochOf('7')).toBe(7);
    expect(epochOf('x')).toBeNull();
  });
  it('derives safe role names and urls', () => {
    expect(roleName('prod', 'A-1')).toBe('uw_cp_prod_a_1');
    expect(roleName('prod', 'a')).not.toBe(roleName('stage', 'a'));
    expect(() => roleName('prod', "a'; drop")).toThrow();
    expect(() => roleName("p'; drop", 'a')).toThrow();
    expect(roleUrl('postgres://admin:x@h:5432/db', 'prod', 'a', 'pw')).toContain('uw_cp_prod_a:pw@');
  });
});

// Drills need an admin-capable dedicated test database. `ha init` re-owns
// every table in the schema, so drill files must not share one database in
// parallel (vitest runs files concurrently by default): `--no-file-parallelism`.
const url = process.env.UNDERWRIGHT_TEST_DATABASE_URL;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until(fn: () => boolean, ms = 15000) { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error('timeout'); await sleep(100); } }

describe.skipIf(!url)('ha drills (postgres)', () => {
  const domain = 'drill';
  const cfg = (id: string) => ({ domainId: domain, instanceId: id, adminUrl: url!, rolePassword: 'drillpw', ttlMs: 2000, heartbeatMs: 300, admissionMarginMs: 300 });
  async function writeAs(id: string) {
    const sql = postgres(roleUrl(url!, domain, id, 'drillpw'), { max: 1, onnotice: () => {} });
    try { await sql`INSERT INTO tasks (id, title, status, priority, created_by) VALUES (${'t-' + id + '-' + Date.now()}, 'x', 'open', 2, ${id})`; return 'ok'; }
    catch (e: any) { return String(e.message); } finally { await sql.end(); }
  }

  const admin = () => postgres(url!, { max: 1, onnotice: () => {} });
  let a: HaController, b: HaController, a2: HaController | null = null;
  let preId = '';

  it('failover-drill: active dies, standby promotes within bound, board state intact', async () => {
    await migrateHa(url!, { domainId: domain, instanceIds: ['a', 'b'], rolePassword: 'drillpw' });
    a = new HaController(cfg('a')); b = new HaController(cfg('b'));
    await a.start(); await until(() => a.state === 'active');
    await b.start();
    expect(b.state).toBe('standby');
    // Election runs as the instance's member role, not the admin: a standby
    // host needs no admin credential to contend.
    const electionUser = admin();
    try {
      const c = await electionUser`SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename = ${roleName(domain, 'a')}`;
      expect(c[0].n).toBeGreaterThan(0);
    } finally { await electionUser.end(); }
    preId = 'pre-' + Date.now();
    const asA = postgres(roleUrl(url!, domain, 'a', 'drillpw'), { max: 1, onnotice: () => {} });
    await asA`INSERT INTO tasks (id, title, status, priority, created_by) VALUES (${preId}, 'pre-failover', 'open', 2, 'a')`;
    // paused leader: A keeps a live session open across the failover
    await asA`SELECT 1`;
    // kill active without release: lease must expire, standby promotes
    const killedAt = Date.now();
    await a.stop(false);
    await until(() => b.state === 'active');
    const window = Date.now() - killedAt;
    expect(window).toBeLessThan(2000 /* ttl */ + 2 * 300 /* heartbeat */ + 1000 /* slack */);
    expect(b.generation).toBeGreaterThan(1);
    // the paused leader's session was terminated in the promotion tx; nothing it sends can commit
    const paused = await asA`INSERT INTO tasks (id, title, status, priority, created_by) VALUES (${'late-' + Date.now()}, 'x', 'open', 2, 'a')`
      .then(() => 'ok', (e: any) => String(e.message));
    expect(paused).not.toBe('ok');
    await asA.end({ timeout: 1 }).catch(() => {});
    const sql = admin();
    try {
      const rows = await sql`SELECT title FROM tasks WHERE id = ${preId}`;
      expect(rows[0]?.title).toBe('pre-failover');
    } finally { await sql.end(); }
    expect(await writeAs('b')).toBe('ok');
  }, 60000);

  it('rejoin-drill: former leader rejoins, demotes, is fenced; single audit stream', async () => {
    const before = Date.now();
    a2 = new HaController(cfg('a')); await a2.start();
    expect(a2.state).toBe('standby');
    expect(a2.readiness().ready).toBe(false);
    expect(() => a2!.assertWritable()).toThrow();
    expect(await writeAs('a')).toMatch(/fenced/);
    // a few heartbeats: a2 must not contend while b's lease is live
    await sleep(1000);
    expect(a2.state).toBe('standby');
    expect(b.state).toBe('active');
    expect(await writeAs('b')).toBe('ok');
    const sql = admin();
    try {
      const mine = await sql`SELECT id FROM tasks WHERE id LIKE 't-a-%'`;
      expect(mine.filter(r => Number(String(r.id).slice(4)) >= before)).toEqual([]);
      const ev = await sql`SELECT kind, instance_id, generation FROM uw_ha_events WHERE domain_id = ${domain} AND kind = 'acquire' ORDER BY id`;
      const gens = ev.map(e => Number(e.generation));
      // strictly increasing generations, exactly one holder per generation
      expect(gens).toEqual([...new Set(gens)].sort((x, y) => x - y));
      const leader = await sql`SELECT holder_id, generation FROM uw_cp_leader WHERE domain_id = ${domain}`;
      expect(leader[0].holder_id).toBe('b');
      expect(Number(leader[0].generation)).toBe(gens[gens.length - 1]);
      expect(ev[ev.length - 1].instance_id).toBe('b');
    } finally { await sql.end(); }
    await a2.stop(); await b.stop(false);
    // Identity alone is not authority: holder b with a lapsed lease is fenced.
    // b stops without release, so the row still names it and no renewer runs.
    const stale = admin();
    try {
      await stale`UPDATE uw_cp_leader SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE domain_id = ${domain}`;
    } finally { await stale.end(); }
    expect(await writeAs('b')).toMatch(/lease expired/);
  }, 60000);

  it('election needs no admin token: passwordless adminUrl + broken bridge still elects', async () => {
    // Production shape: DATABASE_URL carries no password (Lakebase OAuth),
    // and a standby host has no token bridge at all. Election must connect as
    // the instance's member role, so the bridge is never consulted.
    await migrateHa(url!, { domainId: domain, instanceIds: ['a', 'b', 'x'], rolePassword: 'drillpw' });
    const passwordless = new URL(url!);
    passwordless.password = '';
    process.env.UW_PG_TOKEN_CMD = 'false';
    try {
      const x = new HaController({ domainId: domain, instanceId: 'x', adminUrl: passwordless.toString(), rolePassword: 'drillpw', ttlMs: 2000, heartbeatMs: 300 });
      await x.start();
      await until(() => x.state === 'active');
      expect(x.state).toBe('active');
      await x.stop();
    } finally {
      delete process.env.UW_PG_TOKEN_CMD;
    }
  }, 30000);

  it('init on a populated store: rows survive, the leader writes through the fence, every pre-existing table is fenced', async () => {
    // Production starts from a live, populated store whose tables belong to
    // the admin; every other drill calls ha init on an empty database. This
    // proves the migration path: ALTER DEFAULT PRIVILEGES only covers future
    // tables, so existing ones must be granted explicitly, get triggers, and
    // change hands all before the first fenced write.
    const tag = Date.now().toString(36);
    const domain = `pop${tag}`;
    const group = `uw_cp_${domain}_group`;
    const adminRole = `pop_admin_${tag}`;
    const db = `drill_pop_${tag}`;
    const root = postgres(url!, { max: 1, onnotice: () => {} });
    try {
      await root.unsafe(`CREATE ROLE "${adminRole}" LOGIN PASSWORD 'drillpw' CREATEROLE CREATEDB`);
      await root`CREATE DATABASE ${root(db)} OWNER ${root(adminRole)}`;
    } finally { await root.end(); }
    const adminUrl = new URL(url!);
    adminUrl.username = adminRole; adminUrl.password = 'drillpw'; adminUrl.pathname = '/' + db;
    const cleanup = () => postgres(url!, { max: 1, onnotice: () => {} });
    try {
      // Deployed shape: schema exists, owned by the admin, already has rows.
      const core = await PgStore.connect(adminUrl.toString());
      await core.close();
      const seedId = 'seed-' + tag;
      const seed = postgres(adminUrl.toString(), { max: 1, onnotice: () => {} });
      try {
        await seed`INSERT INTO tasks (id, title, status, priority, created_by)
          VALUES (${seedId}, 'pre-ha row', 'open', 2, 'admin')`;
      } finally { await seed.end(); }

      await migrateHa(adminUrl.toString(), { domainId: domain, instanceIds: ['a', 'b'], rolePassword: 'drillpw' });

      const adminSql = postgres(adminUrl.toString(), { max: 1, onnotice: () => {} });
      const asLeader = postgres(roleUrl(adminUrl.toString(), domain, 'a', 'drillpw'), { max: 1, onnotice: () => {} });
      const asStandby = postgres(roleUrl(adminUrl.toString(), domain, 'b', 'drillpw'), { max: 1, onnotice: () => {} });
      try {
        // Every non-election table carries both fence triggers, none skipped.
        const bare = await adminSql`
          SELECT c.relname FROM pg_class c
          WHERE c.relkind IN ('r','p') AND c.relnamespace = current_schema()::regnamespace
            AND c.relname NOT LIKE 'uw\\_%'
            AND (SELECT count(*) FROM pg_trigger g
                 WHERE g.tgrelid = c.oid AND g.tgname IN ('uw_fence_write','uw_fence_delete')) <> 2`;
        expect(bare).toEqual([]);
        const owned = await adminSql`SELECT pg_get_userbyid(relowner) AS owner FROM pg_class WHERE relname = 'tasks'`;
        expect(owned[0].owner).toBe(group);

        // Make 'a' the current holder (lease well inside its window).
        await adminSql`UPDATE uw_cp_leader
          SET holder_id = 'a', role_name = ${roleName(domain, 'a')}, generation = 1,
              lease_expires_at = clock_timestamp() + interval '60 seconds'
          WHERE domain_id = ${domain}`;
        await adminSql`UPDATE uw_cp_members SET epoch = 1 WHERE domain_id = ${domain} AND instance_id = 'a'`;

        // Pre-existing data is readable by the leader; both reads and writes pass the fence.
        const seen = await asLeader`SELECT title FROM tasks WHERE id = ${seedId}`;
        expect(seen[0]?.title).toBe('pre-ha row');
        await asLeader`UPDATE tasks SET title = 'ha-updated' WHERE id = ${seedId}`;
        await asLeader`INSERT INTO tasks (id, title, status, priority, created_by)
          VALUES (${'post-' + tag}, 'post', 'open', 2, 'a')`;

        // The standby and the admin both fail the fence on the same tables.
        const writes: Promise<unknown>[] = [
          asStandby`INSERT INTO tasks (id, title, status, priority, created_by) VALUES (${'sb-' + tag}, 'x', 'open', 2, 'b')`,
          adminSql`UPDATE tasks SET title = 'admin-write' WHERE id = ${seedId}`,
        ];
        for (const w of writes) await expect(w).rejects.toThrow(/fenced/);
        const after = await adminSql`SELECT title FROM tasks WHERE id = ${seedId}`;
        expect(after[0].title).toBe('ha-updated');
      } finally { await asLeader.end(); await asStandby.end(); await adminSql.end(); }
    } finally {
      const drop = cleanup();
      try {
        await drop`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ${db}`;
        await drop`DROP DATABASE IF EXISTS ${drop(db)}`;
        for (const role of [roleName(domain, 'a'), roleName(domain, 'b'), group, adminRole]) {
          await drop`DROP ROLE IF EXISTS ${drop(role)}`.catch(() => {});
        }
      } finally { await drop.end(); }
    }
  }, 60000);

  it('init on a store owned by a third role: membership plus admin option suffices (Lakebase shape)', async () => {
    // Production shape: the tables belong to a separate owner role (uw_owner),
    // not to the admin running ha init. The admin is not a superuser; it holds
    // membership in the owner role and ADMIN OPTION so it can re-grant it.
    // migrateHa must grant member roles, build triggers as the owner, and move
    // ownership to the domain group under those constraints.
    const tag = Date.now().toString(36);
    const domain = `own${tag}`;
    const group = `uw_cp_${domain}_group`;
    const ownerRole = `pop_owner_${tag}`;
    const adminRole = `pop_admin_${tag}`;
    const db = `drill_own_${tag}`;
    const root = postgres(url!, { max: 1, onnotice: () => {} });
    try {
      await root.unsafe(`CREATE ROLE "${ownerRole}" LOGIN PASSWORD 'drillpw'`);
      await root.unsafe(`CREATE ROLE "${adminRole}" LOGIN PASSWORD 'drillpw' CREATEROLE CREATEDB`);
      await root`CREATE DATABASE ${root(db)} OWNER ${root(adminRole)}`;
      await root.unsafe(`GRANT "${ownerRole}" TO "${adminRole}" WITH ADMIN OPTION`);
    } finally { await root.end(); }
    const adminUrl = new URL(url!);
    adminUrl.username = adminRole; adminUrl.password = 'drillpw'; adminUrl.pathname = '/' + db;
    try {
      const core = await PgStore.connect(adminUrl.toString());
      await core.close();
      const adminSql = postgres(adminUrl.toString(), { max: 1, onnotice: () => {} });
      try {
        await adminSql.unsafe(`GRANT USAGE, CREATE ON SCHEMA public TO "${ownerRole}"`);
        // Existing rows, then hand every table to the separate owner role.
        await adminSql`INSERT INTO tasks (id, title, status, priority, created_by)
          VALUES (${'own-' + tag}, 'owned before ha', 'open', 2, 'legacy')`;
        const tables = await adminSql<{ relname: string }[]>`
          SELECT relname FROM pg_class
          WHERE relkind IN ('r','p') AND relnamespace = current_schema()::regnamespace
            AND relname NOT LIKE 'uw\\_%'`;
        for (const t of tables) await adminSql.unsafe(`ALTER TABLE "${t.relname}" OWNER TO "${ownerRole}"`);
      } finally { await adminSql.end(); }

      await migrateHa(adminUrl.toString(), { domainId: domain, instanceIds: ['a', 'b'], rolePassword: 'drillpw' });

      const asLeader = postgres(roleUrl(adminUrl.toString(), domain, 'a', 'drillpw'), { max: 1, onnotice: () => {} });
      const check = postgres(adminUrl.toString(), { max: 1, onnotice: () => {} });
      try {
        const owned = await check`SELECT pg_get_userbyid(relowner) AS owner FROM pg_class WHERE relname = 'tasks'`;
        expect(owned[0].owner).toBe(group);
        await check`UPDATE uw_cp_leader
          SET holder_id = 'a', role_name = ${roleName(domain, 'a')}, generation = 1,
              lease_expires_at = clock_timestamp() + interval '60 seconds'
          WHERE domain_id = ${domain}`;
        await check`UPDATE uw_cp_members SET epoch = 1 WHERE domain_id = ${domain} AND instance_id = 'a'`;
        const seen = await asLeader`SELECT title FROM tasks WHERE id = ${'own-' + tag}`;
        expect(seen[0]?.title).toBe('owned before ha');
        await asLeader`UPDATE tasks SET title = 'fenced-write-ok' WHERE id = ${'own-' + tag}`;
      } finally { await asLeader.end(); await check.end(); }
    } finally {
      const drop = postgres(url!, { max: 1, onnotice: () => {} });
      try {
        await drop`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ${db}`;
        await drop`DROP DATABASE IF EXISTS ${drop(db)}`;
        for (const role of [roleName(domain, 'a'), roleName(domain, 'b'), group, ownerRole, adminRole]) {
          await drop`DROP ROLE IF EXISTS ${drop(role)}`.catch(() => {});
        }
      } finally { await drop.end(); }
    }
  }, 60000);

  it('init works as a CREATEROLE-only admin, not just superuser', async () => {
    // Lakebase's admin can create roles but is not a superuser. Ownership
    // transfer inside ha init is checked against the new owner, so the group
    // needs CREATE on the schema explicitly; without it init dies with
    // "permission denied for schema public" inside the trigger block.
    const tag = Date.now().toString(36);
    const domain = `ns${tag}`;
    const group = `uw_cp_${domain}_group`;
    const role = `drill_admin_${tag}`;
    const db = `drill_ns_${tag}`;
    const root = postgres(url!, { max: 1, onnotice: () => {} });
    try {
      await root.unsafe(`CREATE ROLE "${role}" LOGIN PASSWORD 'drillpw' CREATEROLE CREATEDB`);
      await root`CREATE DATABASE ${root(db)} OWNER ${root(role)}`;
    } finally { await root.end(); }
    const asAdmin = new URL(url!);
    asAdmin.username = role; asAdmin.password = 'drillpw'; asAdmin.pathname = '/' + db;
    try {
      await expect(migrateHa(asAdmin.toString(), { domainId: domain, instanceIds: ['a', 'b'], rolePassword: 'drillpw' }))
        .resolves.toBeUndefined();
      const check = postgres(asAdmin.toString(), { max: 1, onnotice: () => {} });
      try {
        const g = await check`SELECT has_schema_privilege(${group}, 'public', 'CREATE') AS ok`;
        expect(g[0].ok).toBe(true);
        const t = await check`SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = 'uw_fence_write'`;
        expect(t[0].n).toBeGreaterThan(0);
        const own = await check`SELECT count(*)::int AS n FROM pg_class c
          WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
            AND pg_get_userbyid(c.relowner) = ${group}`;
        expect(own[0].n).toBeGreaterThan(0);
        // A standby elects with its own member role: lease UPDATE yes, DELETE no.
        const member = roleName(domain, 'a');
        const priv = await check`SELECT has_table_privilege(${member}, 'uw_cp_leader', 'UPDATE') AS upd,
          has_table_privilege(${member}, 'uw_cp_leader', 'DELETE') AS del,
          has_table_privilege(${member}, 'uw_ha_events', 'INSERT') AS ev`;
        expect(priv[0].upd).toBe(true);
        expect(priv[0].del).toBe(false);
        expect(priv[0].ev).toBe(true);
      } finally { await check.end(); }
    } finally {
      const cleanup = postgres(url!, { max: 1, onnotice: () => {} });
      try {
        await cleanup`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ${db}`;
        await cleanup`DROP DATABASE IF EXISTS ${cleanup(db)}`;
      } finally { await cleanup.end(); }
    }
  }, 60000);

  it('rollback drill: dropping the fence triggers lets a non-member writer commit again', async () => {
    // docs/ha.md rollback step 2, rehearsed: the documented DO block drops
    // both triggers from every non-uw table, after which a connection that
    // is not in uw_cp_members writes normally (the pre-HA single writer).
    const domain = `rb${Date.now().toString(36)}`;
    await migrateHa(url!, { domainId: domain, instanceIds: ['a'], rolePassword: 'drillpw' });
    const id = 'rb-' + Date.now();
    const admin = postgres(url!, { max: 1, onnotice: () => {} });
    const insert = () =>
      admin`INSERT INTO tasks (id, title, status, priority, created_by) VALUES (${id}, 'rollback', 'open', 2, 'admin')`;
    try {
      await expect(insert()).rejects.toThrow(/fenced/);
      await admin.unsafe(`DO $$ DECLARE t record; BEGIN
        FOR t IN SELECT c.relname FROM pg_class c
                 WHERE c.relkind IN ('r','p')
                   AND c.relnamespace = current_schema()::regnamespace
                   AND c.relname NOT LIKE 'uw\\_%' LOOP
          EXECUTE format('DROP TRIGGER IF EXISTS uw_fence_write ON %I', t.relname);
          EXECUTE format('DROP TRIGGER IF EXISTS uw_fence_delete ON %I', t.relname);
        END LOOP;
      END $$`);
      await expect(insert()).resolves.toBeTruthy();
    } finally {
      await admin.end();
      // Restore fencing so later drills against this scratch database still
      // exercise the fence.
      await migrateHa(url!, { domainId: domain, instanceIds: ['a'], rolePassword: 'drillpw' });
    }
  }, 60000);
});
