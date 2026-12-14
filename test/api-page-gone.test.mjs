import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import { createApp } from "../dist/api.js";
import { PageGoneError } from "../dist/browser-client.js";

/**
 * A tab that has gone answers 410 over REST — distinct from a server error,
 * so a caller knows its own tab is gone rather than retrying into someone
 * else's.
 */

async function serve(browserClient) {
  const mcpServer = { createRouter: () => express.Router() };
  const { app } = createApp(mcpServer, browserClient, {}, {}, {});
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

async function navigate(base, body) {
  const res = await fetch(`${base}/api/navigate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

test("POST /api/navigate to a gone pageId answers 410 with the pageId", async () => {
  const calls = [];
  const { server, base } = await serve({
    navigate: async (url, waitUntil, pageId) => {
      calls.push(pageId);
      throw new PageGoneError(pageId);
    },
  });
  try {
    const { status, body } = await navigate(base, { url: "https://example.test/", pageId: "gone" });
    assert.equal(status, 410);
    assert.equal(body.pageId, "gone");
    assert.deepEqual(calls, ["gone"], "the pageId must be passed through to the client");
  } finally {
    server.close();
  }
});

test("any other failure is still a 500, not a 410", async () => {
  const { server, base } = await serve({
    navigate: async () => {
      throw new Error("net::ERR_NAME_NOT_RESOLVED");
    },
  });
  try {
    const { status } = await navigate(base, { url: "https://example.test/", pageId: "p1" });
    assert.equal(status, 500);
  } finally {
    server.close();
  }
});
