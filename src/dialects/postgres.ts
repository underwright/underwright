import type { Dialect } from "./dialect.js";

export class PostgresDialect implements Dialect {
  readonly name = "postgres";

  lockRows(opts: { skipLocked?: boolean; of?: string[] } = {}): string {
    const of = opts.of?.length ? ` OF ${opts.of.join(", ")}` : "";
    return `FOR UPDATE${of}${opts.skipLocked ? " SKIP LOCKED" : ""}`;
  }

  upsert(conflict: string[], update: Record<string, string>): string {
    const target = conflict.join(", ");
    const entries = Object.entries(update);
    if (!entries.length) return `ON CONFLICT (${target}) DO NOTHING`;
    const set = entries.map(([k, v]) => `${k}=${v}`).join(", ");
    return `ON CONFLICT (${target}) DO UPDATE SET ${set}`;
  }

  returning(columns: string[]): string {
    return `RETURNING ${columns.join(", ")}`;
  }

  insertReturning(columns: string[]): string {
    return this.returning(columns);
  }

  cast(expr: string, type: "int" | "text" | "timestamptz" | "interval" | "bigint" | "jsonb"): string {
    return `${expr}::${type}`;
  }

  interval(value: string, unit: "minutes" | "hours", direction: "ago" | "add" = "ago"): string {
    const op = direction === "ago" ? "-" : "+";
    return `now() ${op} interval '${value} ${unit}'`;
  }

  intervalMinutes(expr: string): string {
    return `make_interval(mins => ${expr})`;
  }

  boolLit(value: boolean): string {
    return value ? "true" : "false";
  }

  now(): string {
    return "now()";
  }

  ddl(type: "timestamptz" | "boolean" | "bigint" | "jsonb" | "text" | "int" | "now_default" | "generated_identity_bigint"): string {
    switch (type) {
      case "timestamptz": return "TIMESTAMPTZ";
      case "boolean": return "BOOLEAN";
      case "bigint": return "BIGINT";
      case "jsonb": return "JSONB";
      case "text": return "TEXT";
      case "int": return "INT";
      case "now_default": return "DEFAULT now()";
      case "generated_identity_bigint": return "BIGINT GENERATED ALWAYS AS IDENTITY";
    }
  }
}

export const postgresDialect = new PostgresDialect();
