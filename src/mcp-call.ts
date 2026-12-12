/** gh-637: call a board MCP tool over HTTP — the fallback for sessions whose
 *  MCP client didn't load. Dispatched jobs carry UNDERWRIGHT_MCP_URL +
 *  UNDERWRIGHT_TOKEN in env; `underwright call send_message '{"body":"..."}'
 *  reaches the same tools without an MCP client. */

export async function callTool(url: string, token: string | undefined, name: string, args: Record<string, unknown>): Promise<unknown> {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`board ${res.status}: ${text.slice(0, 300)}`);
  // Response is either a single JSON-RPC object or an SSE stream — take the
  // last data: payload either way.
  let data: any;
  if (text.trimStart().startsWith("event:") || text.includes("\ndata:")) {
    const lines = text.split("\n").filter(l => l.startsWith("data:"));
    if (!lines.length) throw new Error(`empty SSE response: ${text.slice(0, 200)}`);
    data = JSON.parse(lines[lines.length - 1].slice(5).trim());
  } else {
    data = JSON.parse(text);
  }
  if (data?.error) throw new Error(`rpc error ${data.error.code}: ${data.error.message}`);
  const content = data?.result?.content;
  const payload = Array.isArray(content) && content[0]?.type === "text" ? content[0].text : content;
  if (data?.result?.isError) throw new Error(typeof payload === "string" ? payload : JSON.stringify(payload));
  try { return typeof payload === "string" ? JSON.parse(payload) : payload; } catch { return payload; }
}
