import type postgres from "postgres";
import { PgStore, pgClient } from "./pstore.js";

export type HaState = "standby" | "acquiring" | "active" | "draining";

export interface HaReadiness {
  ready: boolean;
  state: HaState;
  domain_id: string;
  instance_id: string;
  holder_id: string | null;
  generation: number;
  epoch: number;
  lease_expires_at: string | null;
  reason: string | null;
  /** Advertised base URL of the current holder — the leader lookup hint for
   *  clients routed to a standby. Null while nobody holds the lease. */
  leader_url: string | null;
  /** Advertised base URLs of every enrolled member — the failover origin list. */
  members: string[];
}

export interface HaConfig {
  domainId: string;
  instanceId: string;
  adminUrl: string;
  /** When set, election runs as this instance's uw_cp_<domain>_<instance>
   *  role (password auth, no OAuth): adminUrl is then only a URL template.
   *  A standby that can reach the store can contend without the admin
   *  credential, so failover does not depend on an external token service. */
  rolePassword?: string;
  /** Public base URL other members and node clients use to reach this
   *  instance — published to uw_cp_members so standbys can redirect. */
  advertiseUrl?: string;
  ttlMs?: number;
  heartbeatMs?: number;
  admissionMarginMs?: number;
  onStateChange?: (state: HaState, readiness: HaReadiness) => void;
}

export class FencedWriteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FencedWriteError";
  }
}

/** True for our own FencedWriteError and for Postgres errors raised by the
 *  uw_fenced_write/uw_fenced_delete triggers (message starts 'fenced:'). */
export function isFencedError(error: unknown): boolean {
  return error instanceof FencedWriteError
    || (error instanceof Error && /\bfenced:/.test(error.message));
}

const NAME = /^[A-Za-z0-9_-]{1,32}$/;

function checkName(value: string, label: string): string {
  if (!NAME.test(value)) throw new Error(`invalid ${label}: ${value}`);
  return value;
}

// The fence resolves a member from current_user alone, so the role must be
// unique across domains sharing one database: uw_cp_<domain>_<instance>.
export function roleName(domainId: string, instanceId: string): string {
  const slug = (value: string, label: string) => checkName(value, label).toLowerCase().replace(/[^a-z0-9_]/g, "_");
  return `uw_cp_${slug(domainId, "domain id")}_${slug(instanceId, "instance id")}`;
}

export function roleUrl(adminUrl: string, domainId: string, instanceId: string, password: string): string {
  const url = new URL(adminUrl);
  url.username = roleName(domainId, instanceId);
  url.password = password;
  return url.toString();
}

export function epochOf(value: string | null | undefined): number | null {
  if (value == null || !/^\d+$/.test(value)) return null;
  return Number(value);
}

export function isFenced(epoch: number | null, generation: number): boolean {
  return epoch == null || epoch !== generation;
}

export interface MigrateOptions {
  domainId: string;
  instanceIds: string[];
  rolePassword: string;
  /** instance_id → public base URL; members also self-register on start. */
  advertiseUrls?: Record<string, string>;
}

export async function migrateHa(adminUrl: string, options: MigrateOptions): Promise<void> {
  const domain = checkName(options.domainId, "domain id");
  const instances = options.instanceIds.map(id => checkName(id, "instance id"));
  const sql = pgClient(adminUrl, { max: 3, onnotice: () => {} });
  try {
    await sql`SELECT pg_advisory_lock(hashtext(${`uw-ha:${domain}`}))`;
    const core = await PgStore.connect(adminUrl);
    await core.close();
    const group = `uw_cp_${domain}_group`;
    await sql.unsafe(`
      CREATE TABLE IF NOT EXISTS uw_cp_leader (
        domain_id text PRIMARY KEY,
        holder_id text,
        role_name text,
        generation bigint NOT NULL DEFAULT 0,
        lease_expires_at timestamptz,
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
      );
      CREATE TABLE IF NOT EXISTS uw_cp_members (
        domain_id text NOT NULL,
        instance_id text NOT NULL,
        role_name text NOT NULL,
        epoch bigint NOT NULL DEFAULT 0,
        advertise_url text,
        PRIMARY KEY (domain_id, instance_id)
      );
      ALTER TABLE uw_cp_members ADD COLUMN IF NOT EXISTS advertise_url text;
      CREATE TABLE IF NOT EXISTS uw_ha_events (
        id bigserial PRIMARY KEY,
        domain_id text NOT NULL,
        kind text NOT NULL,
        instance_id text NOT NULL,
        generation bigint,
        detail text,
        at timestamptz NOT NULL DEFAULT clock_timestamp()
      );
      -- Fence by identity + lease, never by a per-connection GUC. Lakebase
      -- blocks ALTER ROLE SET for custom GUCs and postgres.js has no
      -- onconnect hook, so a pool that reconnects during promotion could stay
      -- permanently fenced. current_user cannot be spoofed and the database
      -- clock ends an ex-leader's writes even before it notices demotion.
      CREATE OR REPLACE FUNCTION uw_fenced_write() RETURNS trigger LANGUAGE plpgsql AS $fn$
      DECLARE
        me uw_cp_members%ROWTYPE;
        lead uw_cp_leader%ROWTYPE;
      BEGIN
        SELECT * INTO me FROM uw_cp_members WHERE role_name = current_user;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'fenced: role % is not an HA member', current_user;
        END IF;
        SELECT * INTO lead FROM uw_cp_leader WHERE domain_id = me.domain_id;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'fenced: no leader for domain %', me.domain_id;
        END IF;
        IF lead.holder_id IS DISTINCT FROM me.instance_id THEN
          RAISE EXCEPTION 'fenced: % is not the leader (holder %)', current_user, coalesce(lead.holder_id, '<none>');
        END IF;
        IF me.epoch <> lead.generation THEN
          RAISE EXCEPTION 'fenced: epoch % != generation %', me.epoch, lead.generation;
        END IF;
        IF lead.lease_expires_at IS NULL OR lead.lease_expires_at <= clock_timestamp() THEN
          RAISE EXCEPTION 'fenced: leader lease expired at %', coalesce(lead.lease_expires_at::text, '<none>');
        END IF;
        RETURN NEW;
      END $fn$;
      CREATE OR REPLACE FUNCTION uw_fenced_delete() RETURNS trigger LANGUAGE plpgsql AS $fn$
      DECLARE
        me uw_cp_members%ROWTYPE;
        lead uw_cp_leader%ROWTYPE;
      BEGIN
        SELECT * INTO me FROM uw_cp_members WHERE role_name = current_user;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'fenced: role % is not an HA member', current_user;
        END IF;
        SELECT * INTO lead FROM uw_cp_leader WHERE domain_id = me.domain_id;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'fenced: no leader for domain %', me.domain_id;
        END IF;
        IF lead.holder_id IS DISTINCT FROM me.instance_id THEN
          RAISE EXCEPTION 'fenced: % is not the leader (holder %)', current_user, coalesce(lead.holder_id, '<none>');
        END IF;
        IF me.epoch <> lead.generation THEN
          RAISE EXCEPTION 'fenced: epoch % != generation %', me.epoch, lead.generation;
        END IF;
        IF lead.lease_expires_at IS NULL OR lead.lease_expires_at <= clock_timestamp() THEN
          RAISE EXCEPTION 'fenced: leader lease expired at %', coalesce(lead.lease_expires_at::text, '<none>');
        END IF;
        RETURN OLD;
      END $fn$;
    `);
    await sql`
      INSERT INTO uw_cp_leader (domain_id, generation) VALUES (${domain}, 0)
      ON CONFLICT (domain_id) DO NOTHING
    `;
    const groupExists = await sql`SELECT 1 FROM pg_roles WHERE rolname = ${group}`;
    if (groupExists.length === 0) await sql.unsafe(`CREATE ROLE "${group}"`);
    // The ownership transfer below is checked against the *new* owner, and
    // Postgres requires that role to have CREATE on the schema. A superuser
    // admin never sees this; a CREATEROLE-only admin (Lakebase) otherwise
    // fails "permission denied for schema public" inside the trigger block.
    await sql.unsafe(`GRANT USAGE, CREATE ON SCHEMA public TO "${group}"`);
    for (const id of instances) {
      const role = roleName(domain, id);
      const password = options.rolePassword.replace(/'/g, "''");
      const existing = await sql`SELECT 1 FROM pg_roles WHERE rolname = ${role}`;
      if (existing.length === 0) {
        await sql.unsafe(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}'`);
      }
      await sql.unsafe(`ALTER ROLE "${role}" WITH LOGIN PASSWORD '${password}'`).catch((error: Error) => {
        // A superuser admin never hits this. On Lakebase only the admin that
        // created a role (or one with ADMIN OPTION) may alter it, so a rerun
        // under a different identity must fail loudly, not half-configure.
        throw new Error(`cannot set the password on ${role}; run ha init as the admin role that created it (${error.message})`);
      });
      await sql.unsafe(`GRANT "${group}" TO "${role}"`);
      await sql.unsafe(`GRANT USAGE, CREATE ON SCHEMA public TO "${role}"`);
      await sql.unsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO "${role}"`);
      await sql.unsafe(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO "${role}"`);
      // Election state sits in uw_% tables, outside the fence. Keep the
      // broad domain-table grant from reaching them, then hand back only the
      // scoped writes election needs: a standby contends with no admin
      // credential, so the database stays the only authority and any host
      // that can reach it can promote. Members share one password per
      // domain, so this is no isolation boundary between them; non-members
      // stay out. DELETE is never granted — the lease is updated or released.
      await sql.unsafe(`REVOKE INSERT, UPDATE, DELETE ON uw_cp_leader, uw_cp_members, uw_ha_events FROM "${role}"`);
      await sql.unsafe(`GRANT SELECT, UPDATE ON uw_cp_leader TO "${role}"`);
      await sql.unsafe(`GRANT SELECT, INSERT, UPDATE ON uw_cp_members TO "${role}"`);
      await sql.unsafe(`GRANT INSERT ON uw_ha_events TO "${role}"`);
      await sql`
        INSERT INTO uw_cp_members (domain_id, instance_id, role_name, epoch, advertise_url)
        VALUES (${domain}, ${id}, ${role}, 0, ${options.advertiseUrls?.[id] ?? null})
        ON CONFLICT (domain_id, instance_id) DO NOTHING
      `;
    }
    const adminRow = await sql`SELECT current_user AS name`;
    const adminRole: string = adminRow[0].name;
    const roles = instances.map(id => roleName(domain, id));
    const ident = (name: string) => `"${name.replace(/"/g, '""')}"`;
    // The admin must be able to act as the group (so it keeps ALTER rights
    // after ownership transfer) and as each member role (so it can set that
    // role's default privileges without superuser).
    await sql.unsafe(`GRANT ${ident(group)} TO ${ident(adminRole)}`);
    for (const role of roles) if (role !== adminRole) await sql.unsafe(`GRANT ${ident(role)} TO ${ident(adminRole)}`);
    // Trigger creation needs ownership; non-superuser admins otherwise fail
    // "must be owner of table" on tables they do not own.
    const owners = await sql<{ owner: string }[]>`
      SELECT DISTINCT pg_get_userbyid(c.relowner) AS owner
      FROM pg_class c
      WHERE c.relkind IN ('r','p') AND c.relnamespace = current_schema()::regnamespace
    `;
    for (const { owner } of owners) {
      if (owner === adminRole || owner === group || owner.startsWith('pg_')) continue;
      await sql.unsafe(`GRANT ${ident(owner)} TO ${ident(adminRole)}`);
    }
    // Create triggers while the admin still controls the tables, then hand
    // ownership to the group. Re-running is idempotent: triggers are dropped
    // and recreated, ownership is already the group.
    await sql.unsafe(`
      DO $do$
      DECLARE
        grp text := '${group}';
        t record;
      BEGIN
        FOR t IN SELECT c.relname FROM pg_class c
                 WHERE c.relkind IN ('r','p')
                   AND c.relnamespace = current_schema()::regnamespace
                   AND c.relname NOT LIKE 'uw\\_%' LOOP
          EXECUTE format('DROP TRIGGER IF EXISTS uw_fence_write ON %I', t.relname);
          EXECUTE format('DROP TRIGGER IF EXISTS uw_fence_delete ON %I', t.relname);
          EXECUTE format('CREATE TRIGGER uw_fence_write BEFORE INSERT OR UPDATE ON %I
                          FOR EACH ROW EXECUTE FUNCTION uw_fenced_write()', t.relname);
          EXECUTE format('CREATE TRIGGER uw_fence_delete BEFORE DELETE ON %I
                          FOR EACH ROW EXECUTE FUNCTION uw_fenced_delete()', t.relname);
          EXECUTE format('ALTER TABLE %I OWNER TO %I', t.relname, grp);
        END LOOP;
      END $do$;
    `);
    // Tables created later by PgStore.connect DDL must stay visible to the
    // standby and writable by the leader. Fence triggers are NOT automatic:
    // re-run `ha init` after any migration that adds tables (docs/ha.md).
    for (const role of new Set([group, adminRole, ...roles])) {
      await sql.unsafe(`ALTER DEFAULT PRIVILEGES FOR ROLE ${ident(role)} IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${ident(group)}`);
      await sql.unsafe(`ALTER DEFAULT PRIVILEGES FOR ROLE ${ident(role)} IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${ident(group)}`);
    }
  } finally {
    await sql`SELECT pg_advisory_unlock(hashtext(${`uw-ha:${domain}`}))`;
    await sql.end();
  }
}

interface LeaderRow {
  holder_id: string | null;
  role_name: string | null;
  generation: string | number;
  lease_expires_at: string | null;
  holder_url: string | null;
}

export class HaController {
  private sql: postgres.Sql | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private currentState: HaState = "standby";
  private currentGeneration = 0;
  private currentEpoch = 0;
  private leader: LeaderRow | null = null;
  private memberUrls: string[] = [];
  private ticking: Promise<void> | null = null;
  private readonly domain: string;
  private readonly instance: string;
  private readonly electionUrl: string;
  private readonly advertiseUrl?: string;
  private readonly ttlMs: number;
  private readonly heartbeatMs: number;
  private readonly marginMs: number;
  private readonly onStateChange?: HaConfig["onStateChange"];

  constructor(config: HaConfig) {
    this.domain = checkName(config.domainId, "domain id");
    this.instance = checkName(config.instanceId, "instance id");
    this.electionUrl = config.rolePassword
      ? roleUrl(config.adminUrl, this.domain, this.instance, config.rolePassword)
      : config.adminUrl;    this.advertiseUrl = config.advertiseUrl;
    this.ttlMs = config.ttlMs ?? 30_000;
    this.heartbeatMs = config.heartbeatMs ?? 5_000;
    // Default must scale with short test TTLs; 30s prod TTL keeps 5s.
    this.marginMs = config.admissionMarginMs ?? Math.min(5_000, Math.floor(this.ttlMs / 4));
    if (this.marginMs >= this.ttlMs) throw new Error("admission margin must be shorter than ttl");
    this.onStateChange = config.onStateChange;
  }

  get state(): HaState {
    return this.currentState;
  }

  get generation(): number {
    return this.currentGeneration;
  }

  async start(): Promise<void> {
    if (this.sql) return;
    this.sql = pgClient(this.electionUrl, { max: 3, onnotice: () => {} });
    if (this.advertiseUrl) {
      await this.sql`
        INSERT INTO uw_cp_members (domain_id, instance_id, role_name, epoch, advertise_url)
        VALUES (${this.domain}, ${this.instance}, ${roleName(this.domain, this.instance)}, 0, ${this.advertiseUrl})
        ON CONFLICT (domain_id, instance_id) DO UPDATE SET advertise_url = EXCLUDED.advertise_url
      `;
    }
    const members = await this.sql`
      SELECT epoch FROM uw_cp_members WHERE domain_id = ${this.domain} AND instance_id = ${this.instance}
    `;
    this.currentEpoch = members.length ? Number(members[0].epoch) : 0;
    await this.refreshLeader();
    const generation = Number(this.leader?.generation ?? 0);
    this.currentGeneration = generation;
    if (this.leader?.holder_id === this.instance && generation === this.currentEpoch && this.leaseAlive()) {
      this.transition("active");
    } else {
      this.transition("standby");
    }
    this.timer = setInterval(() => void this.tick(), this.heartbeatMs);
    this.timer.unref?.();
    await this.tick();
  }

  async stop(release = true): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.tickPromise) await this.tickPromise;
    if (this.sql && release && this.currentState === "active") await this.release();
    if (this.sql) await this.sql.end();
    this.sql = null;
    this.currentState = "standby";
  }

  readiness(): HaReadiness {
    const holder = this.leader?.holder_id ?? null;
    const stale = holder !== this.instance || (Number(this.leader?.generation ?? 0) > this.currentGeneration);
    const expiring = !this.leaseAlive();
    let reason: string | null = null;
    if (this.currentState !== "active") reason = `state=${this.currentState}`;
    else if (stale) reason = "leader changed";
    else if (expiring) reason = "lease expired";
    return {
      ready: this.currentState === "active" && !stale && !expiring,
      state: this.currentState,
      domain_id: this.domain,
      instance_id: this.instance,
      holder_id: holder,
      generation: Number(this.leader?.generation ?? this.currentGeneration),
      epoch: this.currentEpoch,
      lease_expires_at: this.leader?.lease_expires_at ?? null,
      reason,
      leader_url: this.leader?.holder_url ?? null,
      members: [...this.memberUrls],
    };
  }

  assertWritable(): void {
    const r = this.readiness();
    if (!r.ready) throw new FencedWriteError(r.reason ?? "not leader");
    if (this.leaseMsLeft() <= this.marginMs) throw new FencedWriteError("lease within admission margin");
  }

  leaderState(): LeaderRow | null {
    return this.leader;
  }

  private leaseAlive(): boolean {
    return this.leaseMsLeft() > 0;
  }

  private leaseMsLeft(): number {
    if (!this.leader?.lease_expires_at) return -1;
    return new Date(this.leader.lease_expires_at).getTime() - Date.now();
  }

  private transition(state: HaState): void {
    if (this.currentState === state) return;
    this.currentState = state;
    this.onStateChange?.(state, this.readiness());
  }

  private async refreshLeader(): Promise<void> {
    if (!this.sql) return;
    const rows = await this.sql`
      SELECT l.holder_id, l.role_name, l.generation, l.lease_expires_at, m.advertise_url AS holder_url
      FROM uw_cp_leader l
      LEFT JOIN uw_cp_members m ON m.domain_id = l.domain_id AND m.instance_id = l.holder_id
      WHERE l.domain_id = ${this.domain}
    `;
    this.leader = rows[0] as LeaderRow | undefined ?? null;
    const members = await this.sql`
      SELECT advertise_url FROM uw_cp_members
      WHERE domain_id = ${this.domain} AND advertise_url IS NOT NULL ORDER BY instance_id
    `;
    this.memberUrls = members.map(m => m.advertise_url as string);
  }

  private get tickPromise(): Promise<void> | null {
    return this.ticking;
  }

  private async tick(): Promise<void> {
    if (this.ticking) return this.ticking;
    this.ticking = this.runTick().finally(() => { this.ticking = null; });
    return this.ticking;
  }

  private async runTick(): Promise<void> {
    if (!this.sql) return;
    try {
      await this.refreshLeader();
      const generation = Number(this.leader?.generation ?? 0);
      if (this.currentState === "active") {
        if (this.leader?.holder_id !== this.instance || generation !== this.currentGeneration) {
          await this.demote("lost leadership");
          return;
        }
        await this.renew();
        return;
      }
      if (this.leader?.holder_id === this.instance && generation === this.currentEpoch && this.leaseAlive()) {
        this.currentGeneration = generation;
        this.transition("active");
        return;
      }
      if (generation > this.currentGeneration) this.currentGeneration = generation;
      if (!this.leaseAlive()) await this.acquire();
    } catch (error) {
      if (this.currentState === "active") await this.demote(error instanceof Error ? error.message : "renewal failed");
    }
  }

  private async acquire(): Promise<void> {
    if (!this.sql) return;
    this.transition("acquiring");
    const sql = this.sql;
    let acquired: number | null = null;
    await sql.begin(async tx => {
      // One conditional UPDATE is the whole election: whoever flips an
      // expired-or-empty lease wins, and the expiry test runs on the DB
      // clock under the row lock, so a host whose own clock is ahead cannot
      // seize a lease that is still live (and a clock behind cannot stall
      // takeover past a genuinely expired lease).
      const role = roleName(this.domain, this.instance);
      const rows = await tx`
        UPDATE uw_cp_leader
        SET holder_id = ${this.instance}, role_name = ${role},
            generation = generation + 1,
            lease_expires_at = clock_timestamp() + ${this.ttlMs} * interval '1 millisecond',
            updated_at = clock_timestamp()
        WHERE domain_id = ${this.domain}
          AND (holder_id IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= clock_timestamp())
        RETURNING generation
      `;
      if (!rows.length) return;
      const next = Number((rows[0] as { generation: string | number }).generation);
      await tx`
        UPDATE uw_cp_members SET epoch = ${next}
        WHERE domain_id = ${this.domain} AND instance_id = ${this.instance}
      `;
      await tx`
        INSERT INTO uw_ha_events (domain_id, kind, instance_id, generation, detail)
        VALUES (${this.domain}, 'acquire', ${this.instance}, ${next}, ${`ttl_ms=${this.ttlMs}`})
      `;
      acquired = next;
    });
    if (acquired == null) {
      this.transition("standby");
      await this.refreshLeader();
      return;
    }
    this.currentGeneration = acquired;
    this.currentEpoch = acquired;
    // Drop the ex-leader's backends so it cannot finish a transaction, but
    // outside the promotion transaction and best effort: the fence already
    // rejects its writes once this commit lands, and a member role may lack
    // pg_signal_backend (only the admin can signal another role's backends).
    await sql`
      SELECT pg_terminate_backend(pid) FROM pg_stat_activity
      WHERE usename IN (
        SELECT role_name FROM uw_cp_members
        WHERE domain_id = ${this.domain} AND instance_id <> ${this.instance}
      ) AND pid <> pg_backend_pid()
    `.catch(() => {});
    await this.refreshLeader();
    this.transition("active");
  }

  private async renew(): Promise<void> {
    if (!this.sql) return;
    const rows = await this.sql`
      UPDATE uw_cp_leader
      SET lease_expires_at = clock_timestamp() + ${this.ttlMs} * interval '1 millisecond',
          updated_at = clock_timestamp()
      WHERE domain_id = ${this.domain} AND holder_id = ${this.instance}
        AND generation = ${this.currentGeneration}
      RETURNING lease_expires_at
    `;
    if (!rows.length) {
      await this.demote("lease renewal rejected");
      return;
    }
    this.leader = { ...(this.leader as LeaderRow), lease_expires_at: (rows[0] as any).lease_expires_at };
  }

  private async demote(reason: string): Promise<void> {
    this.transition("draining");
    if (this.sql) {
      await this.sql`
        INSERT INTO uw_ha_events (domain_id, kind, instance_id, generation, detail)
        VALUES (${this.domain}, 'demote', ${this.instance}, ${this.currentGeneration}, ${reason})
      `;
    }
    await this.refreshLeader();
    this.currentGeneration = Number(this.leader?.generation ?? this.currentGeneration);
    this.transition("standby");
  }

  private async release(): Promise<void> {
    if (!this.sql) return;
    await this.sql`
      UPDATE uw_cp_leader
      SET holder_id = NULL, role_name = NULL, lease_expires_at = NULL, updated_at = clock_timestamp()
      WHERE domain_id = ${this.domain} AND holder_id = ${this.instance}
        AND generation = ${this.currentGeneration}
    `;
    await this.sql`
      INSERT INTO uw_ha_events (domain_id, kind, instance_id, generation, detail)
      VALUES (${this.domain}, 'release', ${this.instance}, ${this.currentGeneration}, 'shutdown')
    `;
  }
}

/** gh-601: read-only fence picture for one member, straight from the
 *  election tables — what `underwright status` reports when run beside the
 *  store (no serve process to ask). A member admits writes only while it
 *  holds an unexpired lease at its own epoch; otherwise uw_fenced_write
 *  rejects them. */
export async function readHaFence(url: string, domainId: string, instanceId: string, now = Date.now()) {
  const sql = pgClient(url, { max: 1, onnotice: () => {} });
  try {
    const [lead] = await sql`
      SELECT l.holder_id, l.generation, l.lease_expires_at, m.advertise_url AS holder_url
      FROM uw_cp_leader l
      LEFT JOIN uw_cp_members m ON m.domain_id = l.domain_id AND m.instance_id = l.holder_id
      WHERE l.domain_id = ${checkName(domainId, "domain id")}`;
    const [me] = await sql`SELECT epoch FROM uw_cp_members WHERE domain_id = ${domainId} AND instance_id = ${checkName(instanceId, "instance id")}`;
    const generation = Number(lead?.generation ?? 0);
    const epoch = me ? epochOf(String(me.epoch)) : null;
    const leaseAt = lead?.lease_expires_at ? new Date(lead.lease_expires_at).getTime() : NaN;
    const leaseAlive = Number.isFinite(leaseAt) && leaseAt > now;
    const holder = (lead?.holder_id as string | null) ?? null;
    const fenced = holder !== instanceId || !leaseAlive || isFenced(epoch, generation);
    return {
      ready: !fenced, holder_id: holder, generation, epoch,
      lease_expires_at: Number.isFinite(leaseAt) ? new Date(leaseAt).toISOString() : null,
      leader_url: (lead?.holder_url as string | null) ?? null,
      reason: !fenced ? null : holder !== instanceId ? `holder is ${holder ?? "nobody"}` : !leaseAlive ? "lease expired" : `epoch ${epoch} != generation ${generation}`,
    };
  } finally {
    await sql.end();
  }
}
