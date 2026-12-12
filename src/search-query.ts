// search_context query normaliser — one parse, two backends (task-de5cabc4).
//
// Both stores used to hand the raw query to their engine: SQLite passed it to
// FTS5 MATCH (where `node-safety` is a syntax error: "no such column: safety")
// and Postgres stripped non-word chars and ANDed the remains via to_tsquery
// (so `resist*` lost its prefix). Parsing once here keeps matching identical:
//
//   - whitespace separates tokens; every token is a required term (AND);
//   - non-word chars inside a token split it into more AND'd words, so
//     `node-safety` ≡ `node safety` (both engines index hyphen parts);
//   - a trailing `*` on a token makes its last word a prefix match.
//
// Engine operators (OR, NEAR, quotes, column filters) are deliberately not
// passed through: the store contract is the same plain syntax on both.

export type SearchTerm = { word: string; prefix: boolean };

/** Kinds searched when the caller passes none. */
export const SEARCH_KINDS = ["helper", "artifact", "evidence", "symbol"] as const;

/** Rows returned per search_context call, across kinds. */
export const SEARCH_LIMIT = 20;

/** Highlight markers in snippets (FTS5 snippet() / ts_headline StartSel). */
export const SNIPPET_START = ">>>";
export const SNIPPET_STOP = "<<<";

export function parseSearchQuery(query: string): SearchTerm[] {
  const out: SearchTerm[] = [];
  for (const tok of query.trim().split(/\s+/)) {
    const prefix = tok.endsWith("*");
    const words = tok.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    words.forEach((w, i) => out.push({ word: w.toLowerCase(), prefix: prefix && i === words.length - 1 }));
  }
  return out;
}

/** FTS5 MATCH expression over the searchable columns only — entity_type and
 *  entity_id are not content (otherwise "helper" matches every helper). */
export function toFts5Match(terms: SearchTerm[]): string {
  return `{title content} : (${terms.map((t) => `"${t.word}"${t.prefix ? "*" : ""}`).join(" AND ")})`;
}

/** to_tsquery input. Words are letters/digits only, so no tsquery escaping is needed. */
export function toTsQuery(terms: SearchTerm[]): string {
  return terms.map((t) => `${t.word}${t.prefix ? ":*" : ""}`).join(" & ");
}

/** Kinds to search: explicit list, or every kind when none given. */
export function searchKinds(kinds?: string[]): Set<string> {
  return new Set(kinds?.length ? kinds : SEARCH_KINDS);
}
