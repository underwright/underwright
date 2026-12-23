import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { callTool } from "../src/mcp-call.js";

let server: Server | undefined;
afterEach(() => { server?.close(); server = undefined; });

async function stub(handler: (body: any, auth: string | undefined) => [number, string]) {
  let seen: { body: any; auth: string | undefined } = { body: null, auth: undefined };
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", c => raw += c);
    req.on("end", () => {
      seen = { body: JSON.parse(raw), auth: req.headers.authorization };
      const [code, text] = handler(seen.body, seen.auth);
      res.writeHead(code, { "content-type": "text/event-stream" });
      res.end(text);
    });
  });
  await new Promise(r => server!.listen(0, r));
  const port = (server!.address() as any).port;
  return { url: `http://127.0.0.1:${port}/mcp`, seen: () => seen };
}

const sse = (obj: any) => `event: message\ndata: ${JSON.stringify(obj)}\n\n`;

describe("callTool (gh-637)", () => {
  it("POSTs tools/call with bearer token and unwraps SSE text content", async () => {
    const s = await stub((body, auth) => {
      expect(body.method).toBe("tools/call");
      expect(body.params.name).toBe("send_message");
      expect(body.params.arguments.body).toBe("blocked on creds");
      expect(auth).toBe("Bearer tok-1");
      return [200, sse({ result: { content: [{ type: "text", text: '{"id":"msg-1"}' }] } })];
    });
    const out = await callTool(s.url, "tok-1", "send_message", { to: "human", from: "agent-x", body: "blocked on creds" });
    expect(out).toEqual({ id: "msg-1" });
  });

  it("parses a plain JSON-RPC response too", async () => {
    const s = await stub(() => [200, JSON.stringify({ result: { content: [{ type: "text", text: '{"ok":true}' }] } })]);
    const out = await callTool(s.url, undefined, "board", {});
    expect(out).toEqual({ ok: true });
  });

  it("throws on tool-level isError", async () => {
    const s = await stub(() => [200, sse({ result: { isError: true, content: [{ type: "text", text: "unauthorized" }] } })]);
    await expect(callTool(s.url, "bad", "send_message", { body: "x" })).rejects.toThrow("unauthorized");
  });

  it("throws on rpc error object", async () => {
    const s = await stub(() => [200, sse({ error: { code: -32602, message: "bad args" } })]);
    await expect(callTool(s.url, "t", "update_task", {})).rejects.toThrow("-32602");
  });
});
