#!/usr/bin/env node
// OSS boundary gate (gh-277, ADR-0015 "not even in transit").
//
// Pro implementation code never belongs in this repo — not on main, not in
// branches, not in open PRs. What MAY land is a minimal seam: interfaces,
// types, and stubs whose bodies throw not-implemented or delegate to
// injected callbacks.
//
// A file is a boundary candidate when its name matches a pro module name
// (PRO_FILE_RE) or its code carries a pro-feature implementation signature
// (SIGNALS). A candidate is allowed only when every statement is a
// declaration, a stub body (throw / delegate / bare return), or a benign
// initializer — anything else is working Pro logic and the gate fails.
//
// Usage:
//   node scripts/oss-boundary.mjs                 scan src/ and test/
//   node scripts/oss-boundary.mjs --base <ref> --ref <ref>
//                                                 scan files changed between
//                                                 merge-base(<base>,<ref>) and <ref>
//                                                 (used by the branch audit)
//
// Exit 1 with one line per violation; exit 0 when clean. Vitest imports the
// exported helpers for fixture-driven red/green tests.

import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

// Pro module names — matches the tier roster in ADR-0015.
export const PRO_FILE_RE = /^(?:ha|serve-ha|failover|leader|election|license|entitlement|sso|saml|oidc|rbac|tenant|tenancy|org-analytics|fleet-analytics|compliance)(?:[.-]|$)/i;

// Implementation signatures. Chosen so that every entry has ZERO hits in the
// current tree (verified 2026-12-02): generic words like "failover" (seat
// quota), "epoch" (scheduler), "heartbeat" (starvation), "audit" (audit log)
// and bare "LICENSE" (the file name) are OSS features and must NOT appear
// here. Each word W is expanded to catch `w` at a boundary, `w_id`, `wId`,
// `W`-camel and `W`-upper forms, so both snake_case and camelCase identifiers
// match. Comments are excluded — only code tokens are scanned.
const W = w => `(?:\\b|_)${w}(?![a-z0-9])|${w[0].toUpperCase()}${w.slice(1)}|${w.toUpperCase()}\\b`;
export const SIGNALS = [
  ["ha/leader-election", new RegExp(`${W("leader")}|${W("standby")}|${W("election")}|active[\\s_/.-]standby|primary[\\s_/.-]replica|Fenc(?:ed|ing)|fenc(?:ed|ing)[\\s_-]?(?:write|delete|token|read|store)|uw_cp_leader|uw_ha`)],
  ["license-enforcement", new RegExp(`licen[cs]e[\\s_-]?(?:key|check|verif|enforc|gate|payload|issu|sign)|licen[cs]e[A-Z]|Licen[cs]e|${W("entitlement")}`)],
  ["sso-rbac", new RegExp(`${W("sso")}|${W("saml")}|${W("oidc")}|${W("rbac")}|role[\\s_-]?based[\\s_-]?access|RoleBased`)],
  ["org-analytics", new RegExp(`(?:org|fleet)[\\s_-]?analytics|OrgAnalytics|FleetAnalytics|(?:compliance|audit)[\\s_-]?report|ComplianceReport|AuditReport`)],
  ["tenancy", new RegExp(`(?:\\b|_)tenan(?:t|ts|cy)(?![a-z0-9])|Tenan(?:t|ts|cy)|TENAN(?:T|TS|CY)|multi[\\s_-]?tenant`)],
];

// Directories scanned in tree mode. Exempt: the gate's own test file (its
// red/green fixtures deliberately contain pro signatures) and init.ts, whose
// AGENTS_MD scaffold template embeds the boundary policy text naming every
// pro area — the signal hits there are the rulebook, not an implementation.
const SCAN_DIRS = ["src", "test"];
const SELF_EXEMPT = new Set(["test/oss-boundary.test.ts", "src/init.ts"]);

// Callee roots that count as "delegate to an injected callback".
const DELEGATE_ROOTS = new Set([
  "deps", "dep", "opts", "options", "config", "impl", "implementation",
  "handlers", "hooks", "callbacks", "injected", "delegate", "delegates",
  "provider", "backend", "pro", "features",
]);

// Globals a stub may legitimately construct/call in initializers and bodies.
const SAFE_GLOBALS = new Set([
  "Object", "Array", "Map", "Set", "WeakMap", "WeakSet", "Promise", "JSON",
  "Number", "String", "Boolean", "BigInt", "Symbol", "RegExp", "Date",
  "Error", "TypeError", "RangeError", "AggregateError", "URIError",
  "EvalError", "ReferenceError", "SyntaxError", "URL", "URLSearchParams",
  "Buffer", "Reflect", "Intl", "Math", "structuredClone", "queueMicrotask",
]);

// Identifier (or `this`) at the root of a callee chain: deps.ha.ready(x) →
// "deps", this.impl.run() → "this", wrap()() → "wrap".
function rootOf(expr) {
  let node = expr;
  for (;;) {
    if (ts.isCallExpression(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      node = node.expression;
      continue;
    }
    break;
  }
  if (node.kind === ts.SyntaxKind.ThisKeyword) return "this";
  return ts.isIdentifier(node) ? node.text : null;
}

// Walk the parsed tree once: collect declared names (params, vars, imports,
// functions, classes) — calls rooted at them count as delegation because the
// declaration itself is checked separately — and judge every statement.
function analyze(sourceFile) {
  const declared = new Set();
  const problems = [];

  const collectNames = node => {
    if (ts.isParameter(node) || ts.isVariableDeclaration(node) || ts.isFunctionDeclaration(node) ||
        ts.isClassDeclaration(node) || ts.isImportSpecifier(node) || ts.isImportClause(node) ||
        ts.isNamespaceImport(node) || ts.isEnumDeclaration(node) || ts.isBindingElement(node)) {
      if (node.name && ts.isIdentifier(node.name)) declared.add(node.name.text);
      if (node.name && ts.isBindingPattern(node.name)) node.name.elements.forEach(el => {
        if (!ts.isOmittedExpression(el) && ts.isIdentifier(el.name)) declared.add(el.name.text);
      });
    }
    ts.forEachChild(node, collectNames);
  };
  collectNames(sourceFile);

  const delegationCall = expr => {
    if (!ts.isCallExpression(expr)) return false;
    const root = rootOf(expr.expression);
    return root === "this" || DELEGATE_ROOTS.has(root) || declared.has(root) || SAFE_GLOBALS.has(root);
  };

  const benignExpr = expr => {
    if (!expr) return true;
    if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) return fnOk(expr);
    if (ts.isCallExpression(expr)) return delegationCall(expr) && expr.arguments.every(benignExpr);
    if (ts.isNewExpression(expr)) return benignExpr(expr.expression) || delegationCall(expr);
    if (ts.isAsExpression(expr) || ts.isParenthesizedExpression(expr) || ts.isTypeAssertionExpression?.(expr) || ts.isNonNullExpression(expr)) return benignExpr(expr.expression);
    if (ts.isObjectLiteralExpression(expr)) return expr.properties.every(p =>
      !ts.isPropertyAssignment(p) || benignExpr(p.initializer));
    if (ts.isArrayLiteralExpression(expr)) return expr.elements.every(benignExpr);
    if (ts.isConditionalExpression(expr)) return benignExpr(expr.condition) && benignExpr(expr.whenTrue) && benignExpr(expr.whenFalse);
    if (ts.isBinaryExpression(expr)) return benignExpr(expr.left) && benignExpr(expr.right);
    if (ts.isPrefixUnaryExpression(expr)) return benignExpr(expr.operand);
    if (ts.isTemplateExpression(expr)) return expr.templateSpans.every(s => benignExpr(s.expression));
    // Identifiers, literals, property/element access, `this` are inert.
    return !ts.isAwaitExpression(expr) && !ts.isYieldExpression(expr);
  };

  const stmtOk = stmt => {
    if (ts.isThrowStatement(stmt)) return true;
    if (ts.isReturnStatement(stmt)) return !stmt.expression || delegationCall(stmt.expression) || benignExpr(stmt.expression);
    if (ts.isExpressionStatement(stmt)) return delegationCall(stmt.expression);
    return false;
  };

  const fnOk = fn => {
    if (!fn.body) return true; // declaration / overload
    if (!ts.isBlock(fn.body)) return delegationCall(fn.body); // expression-bodied arrow
    const bad = fn.body.statements.find(s => !stmtOk(s));
    if (bad) {
      problems.push(`line ${lineOf(bad)}: working logic in ${fnName(fn)} — stub bodies may only throw, delegate to injected callbacks, or return`);
      return false;
    }
    return true;
  };

  const memberOk = m => {
    if (ts.isMethodDeclaration(m) || ts.isConstructorDeclaration(m) || ts.isGetAccessorDeclaration(m) || ts.isSetAccessorDeclaration(m)) return fnOk(m);
    if (ts.isPropertyDeclaration(m)) return benignExpr(m.initializer);
    return true; // index signatures, semicolon class elements
  };

  const lineOf = node => sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
  const fnName = fn => (fn.name && fn.name.text) || (ts.isMethodDeclaration(fn) || ts.isConstructorDeclaration(fn) ? "method" : "function");

  const topOk = stmt => {
    if (ts.isImportDeclaration(stmt) || ts.isImportEqualsDeclaration(stmt) || ts.isExportDeclaration(stmt)) return true;
    if (ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt) || ts.isEnumDeclaration(stmt) || ts.isModuleDeclaration(stmt)) return true;
    if (ts.isFunctionDeclaration(stmt)) return fnOk(stmt);
    if (ts.isClassDeclaration(stmt)) return stmt.members.every(memberOk);
    if (ts.isVariableStatement(stmt)) return stmt.declarationList.declarations.every(d => benignExpr(d.initializer));
    if (ts.isExportAssignment(stmt)) return ts.isIdentifier(stmt.expression);
    if (ts.isEmptyStatement(stmt)) return true;
    return false;
  };

  for (const stmt of sourceFile.statements) {
    if (!topOk(stmt)) problems.push(`line ${lineOf(stmt)}: top-level statement is not a declaration or stub — working Pro logic`);
  }
  return problems;
}

// Token text with comments stripped (scanner skips trivia) — signals match
// code, so a comment saying "SSO lands in pro" cannot trip the gate.
export function codeText(source) {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard);
  scanner.setText(source);
  const out = [];
  while (scanner.scan() !== ts.SyntaxKind.EndOfFileToken) out.push(scanner.getTokenText());
  return out.join(" ");
}

// -> { flagged, signals, stub, problems }
export function scanSource(path, source) {
  const base = path.split("/").pop();
  const signals = [];
  if (PRO_FILE_RE.test(base)) signals.push(`pro module name: ${base}`);
  const code = codeText(source);
  for (const [id, re] of SIGNALS) if (re.test(code)) signals.push(id);
  if (!signals.length) return { flagged: false, signals, stub: true, problems: [] };
  const sf = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const problems = analyze(sf);
  return { flagged: true, signals, stub: problems.length === 0, problems };
}

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* walk(p);
    else if (/\.(?:ts|mts|cts|tsx)$/.test(name)) yield p;
  }
}

export function scanTree(root, dirs = SCAN_DIRS) {
  const violations = [];
  let scanned = 0;
  for (const dir of dirs) {
    let files;
    try { files = [...walk(join(root, dir))]; } catch { continue; }
    for (const file of files) {
      const rel = relative(root, file).split("\\").join("/");
      if (SELF_EXEMPT.has(rel)) continue;
      scanned++;
      const r = scanSource(rel, readFileSync(file, "utf8"));
      if (r.flagged && !r.stub) violations.push({ path: rel, ...r });
    }
  }
  return { violations, scanned };
}

// Files changed between merge-base(base, ref) and ref, scanned at ref.
export function scanRef(root, ref, base = "origin/main") {
  const mb = execFileSync("git", ["merge-base", base, ref], { cwd: root, encoding: "utf8" }).trim();
  const names = execFileSync("git", ["diff", "--name-only", "--diff-filter=d", `${mb}..${ref}`], { cwd: root, encoding: "utf8" })
    .split("\n").filter(n => /^(?:src|test)\/.*\.(?:ts|mts|cts|tsx)$/.test(n) && !SELF_EXEMPT.has(n));
  const violations = [];
  for (const name of names) {
    let text;
    try { text = execFileSync("git", ["show", `${ref}:${name}`], { cwd: root, encoding: "utf8" }); }
    catch { continue; }
    const r = scanSource(name, text);
    if (r.flagged && !r.stub) violations.push({ path: name, ref, ...r });
  }
  return { violations, scanned: names.length };
}

function main() {
  const args = process.argv.slice(2);
  const at = flag => { const i = args.indexOf(flag); return i === -1 ? undefined : args[i + 1]; };
  const root = process.cwd();
  const ref = at("--ref");
  const base = at("--base") ?? "origin/main";
  const { violations, scanned } = ref ? scanRef(root, ref, base) : scanTree(root);
  for (const v of violations) {
    console.log(`VIOLATION ${v.path}${v.ref ? ` (${v.ref})` : ""}: ${v.signals.join(", ")}`);
    for (const p of v.problems) console.log(`  ${p}`);
  }
  if (violations.length) {
    console.log(`oss-boundary: ${violations.length} file(s) carry working Pro implementation logic — move them to underwright-pro or reduce to stubs (ADR-0015)`);
    process.exit(1);
  }
  console.log(`oss-boundary: clean (${scanned} files scanned${ref ? ` on ${ref} vs ${base}` : ""})`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
