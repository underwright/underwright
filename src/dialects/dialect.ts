/** ADR-0014 dialect seam: engine-specific SQL constructs behind a small interface.
 *  PgStore authors shared `?`-placeholder SQL; flagged constructs route here so a
 *  second engine is a dialect module + thin driver adapter, not a 90K port. */
export interface Dialect {
  readonly name: string;
  /** Row-lock clause for claim/dequeue reads. `skipLocked` => SKIP LOCKED. */
  lockRows(opts?: { skipLocked?: boolean; of?: string[] }): string;
  /** Upsert clause. `conflict` is the conflict target columns/constraint expr;
   *  `update` maps column -> RHS expr (EXCLUDED/VALUES), empty => DO NOTHING. */
  upsert(conflict: string[], update: Record<string, string>): string;
  /** Append RETURNING/OUTPUT for a write that must yield rows. */
  returning(columns: string[]): string;
  /** Insert ... returning (ADR-0014 name). */
  insertReturning(columns: string[]): string;
  /** Type cast expression. */
  cast(expr: string, type: "int" | "text" | "timestamptz" | "interval" | "bigint" | "jsonb"): string;
  /** Interval expression: `now() +/- interval`. `unit` is minutes/hours literal in SQL. */
  interval(value: string, unit: "minutes" | "hours", direction?: "ago" | "add"): string;
  /** Interval from integer minutes expression (e.g. make_interval(mins => $n::int)). */
  intervalMinutes(expr: string): string;
  /** Boolean literal in predicates/values. */
  boolLit(value: boolean): string;
  /** Current timestamp expression. */
  now(): string;
  /** DDL type mapping for the portable schema surface. */
  ddl(type: "timestamptz" | "boolean" | "bigint" | "jsonb" | "text" | "int" | "now_default" | "generated_identity_bigint"): string;
}
