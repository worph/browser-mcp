import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import express from "express";

delete process.env.AUTH_TOKEN;
const { createApp } = await import("../dist/api.js");

/**
 * Passwords and cookies travel in request bodies. A body that fails to parse is
 * attached to the parser's error, and V8 quotes part of it in the message.
 */
test("a body that fails to parse is logged without its content", async (t) => {
  const mcpServer = { createRouter: () => express.Router().post("/", express.json()) };
  const { app } = createApp(mcpServer, {}, {}, {}, {});
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const logged = t.mock.method(console, "error", () => {});

  for (const path of ["/api/action", "/mcp"]) {
    for (const body of ['{"action":"type","text":"CANARY"', '{"text":CANARY}']) {
      logged.mock.resetCalls();
      const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
      assert.equal(res.status, 500);
      assert.equal(logged.mock.callCount(), 1);
      const [line, ...rest] = logged.mock.calls[0].arguments;
      assert.deepEqual(rest, []);
      assert.match(line, /^POST \/\S* failed: entity\.parse\.failed$/);
    }
  }
});
