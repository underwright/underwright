import type { Dialect } from "./dialect.js";

/** ADR-0014 step 3 stub: compiles against the Dialect interface without touching
 *  store method bodies. Methods throw until the MySQL driver/adapter lands. */
export class MysqlDialect implements Dialect {
  readonly name = "mysql";

  lockRows(_opts: { skipLocked?: boolean; of?: string[] } = {}): string {
    throw new Error("MysqlDialect.lockRows not implemented");
  }
  upsert(_conflict: string[], _update: Record<string, string>): string {
    throw new Error("MysqlDialect.upsert not implemented");
  }
  returning(_columns: string[]): string {
    throw new Error("MysqlDialect.returning not implemented");
  }
  insertReturning(_columns: string[]): string {
    throw new Error("MysqlDialect.insertReturning not implemented");
  }
  cast(_expr: string, _type: "int" | "text" | "timestamptz" | "interval" | "bigint" | "jsonb"): string {
    throw new Error("MysqlDialect.cast not implemented");
  }
  interval(_value: string, _unit: "minutes" | "hours", _direction: "ago" | "add" = "ago"): string {
    throw new Error("MysqlDialect.interval not implemented");
  }
  intervalMinutes(_expr: string): string {
    throw new Error("MysqlDialect.intervalMinutes not implemented");
  }
  boolLit(_value: boolean): string {
    throw new Error("MysqlDialect.boolLit not implemented");
  }
  now(): string {
    throw new Error("MysqlDialect.now not implemented");
  }
  ddl(_type: "timestamptz" | "boolean" | "bigint" | "jsonb" | "text" | "int" | "now_default" | "generated_identity_bigint"): string {
    throw new Error("MysqlDialect.ddl not implemented");
  }
}

export const mysqlDialect = new MysqlDialect();
