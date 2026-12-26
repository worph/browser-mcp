import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { WebSocketServer } from "ws";
import { UpstreamClient } from "../dist/upstream-client.js";

/** An MCP child that answers `initialize`, then fails `tools/list`. */
const STUB = `
const fs = require("node:fs");
fs.appendFileSync(process.env.STUB_PIDS, process.pid + "\\n");
const reply = (body) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...body }) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") {
    reply({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "stub", version: "1" } } });
  } else if (method === "tools/list") {
    reply({ id, error: { code: -32603, message: "no tools today" } });
  }
});
`;

/** An MCP child whose every tool call fails with disconnect-like text. */
const SESSION_CLOSED_STUB = `
const fs = require("node:fs");
const reply = (body) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...body }) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") {
    reply({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "stub", version: "1" } } });
  } else if (method === "tools/list") {
    reply({ id, result: { tools: [] } });
  } else if (method === "tools/call") {
    fs.appendFileSync(process.env.STUB_CALLS, params.name + "\\n");
    reply({ id, result: { content: [{ type: "text", text: "Error: session closed" }], isError: true } });
  }
});
`;

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("a connect that fails on tools/list does not leave its child running", { timeout: 15000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "browser-mcp-upstream-"));
  const stub = path.join(dir, "stub.cjs");
  const pidFile = path.join(dir, "pids");
  fs.writeFileSync(stub, STUB);
  process.env.STUB_PIDS = pidFile;
  process.env.CHROME_DEVTOOLS_MCP_CMD = `${process.execPath} ${stub}`;
  const pids = () => fs.readFileSync(pidFile, "utf8").trim().split("\n").map(Number);
  t.after(() => {
    delete process.env.STUB_PIDS;
    delete process.env.CHROME_DEVTOOLS_MCP_CMD;
    for (const pid of pids().filter(isAlive)) process.kill(pid, "SIGKILL");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const client = new UpstreamClient({ browserUrl: "http://127.0.0.1:1" });
  await assert.rejects(client.connect(), /no tools today/);
  assert.equal(pids().length, 1);
  assert.deepEqual(pids().filter(isAlive), []);
});

/** A CDP endpoint serving /json/version, and the browser WebSocket if `answersCdp`. */
async function fakeChrome(t, { answersCdp }) {
  const server = http.createServer((_req, res) => {
    const { port } = server.address();
    res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/x` }));
  });
  if (answersCdp) {
    new WebSocketServer({ server }).on("connection", (ws) => {
      ws.on("message", (data) => ws.send(JSON.stringify({ id: JSON.parse(data.toString()).id, result: {} })));
    });
  }
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

/** Make one tool call that fails with "session closed"; report what it caused. */
async function callFailingWithSessionClosed(t, browserUrl) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "browser-mcp-upstream-"));
  const stub = path.join(dir, "stub.cjs");
  const callFile = path.join(dir, "calls");
  fs.writeFileSync(stub, SESSION_CLOSED_STUB);
  process.env.STUB_CALLS = callFile;
  process.env.CHROME_DEVTOOLS_MCP_CMD = `${process.execPath} ${stub}`;
  let restarts = 0;
  const client = new UpstreamClient({
    browserUrl,
    restartBrowser: async () => {
      restarts++;
    },
  });
  t.after(async () => {
    await client.close();
    delete process.env.STUB_CALLS;
    delete process.env.CHROME_DEVTOOLS_MCP_CMD;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const result = await client.callTool("evaluate_script", {});
  const calls = fs.readFileSync(callFile, "utf8").trim().split("\n").length;
  return { result, restarts, calls };
}

test("a disconnect-like tool error from a healthy Chrome is returned as is", { timeout: 15000 }, async (t) => {
  const { result, restarts, calls } = await callFailingWithSessionClosed(t, await fakeChrome(t, { answersCdp: true }));
  assert.equal(result.isError, true);
  assert.equal(result.content[0].text, "Error: session closed");
  assert.equal(restarts, 0);
  assert.equal(calls, 1);
});

test("a disconnect-like tool error from a dead Chrome restarts it and retries once", { timeout: 15000 }, async (t) => {
  const { restarts, calls } = await callFailingWithSessionClosed(t, "http://127.0.0.1:1");
  assert.equal(restarts, 1);
  assert.equal(calls, 2);
});

test("a Chrome that serves HTTP but not CDP is restarted too", { timeout: 15000 }, async (t) => {
  const { restarts, calls } = await callFailingWithSessionClosed(t, await fakeChrome(t, { answersCdp: false }));
  assert.equal(restarts, 1);
  assert.equal(calls, 2);
});
