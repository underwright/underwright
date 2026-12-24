/** gh-188: lint an Upptime config (YAML text) for the Underwright status page.
 *  Pure function, no I/O — shared by scripts/validate/188.mjs and
 *  test/status-page.test.ts. Returns a list of problems; empty means ok. */
export function lintUpptime(text) {
  const problems = [];
  const body = text.split("\n").filter(l => !l.trim().startsWith("#")).join("\n");
  if (!/url:\s*\S*\/health\s*$/m.test(body)) problems.push("no site probes /health");
  if (!/expectedStatusCodes:\s*\n\s*-\s*200/m.test(body)) problems.push("no expectedStatusCodes 200");
  if (!/cname:\s*status\.underwright\.dev\s*$/m.test(body)) problems.push("cname is not status.underwright.dev");
  if (/authorization|bearer|uw_(node|worker)_|UNDERWRIGHT_TOKEN|[?&]token=/i.test(body)) problems.push("config carries a credential");
  if (/url:\s*\S*\/(mcp|events|board|nodes\/|worker\/)/m.test(body)) problems.push("config probes an authenticated surface");
  return problems;
}

