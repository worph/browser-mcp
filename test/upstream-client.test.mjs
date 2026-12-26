import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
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
