import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Env vars override the config file key by key: setting one key in a section
 * must not throw away the file's other keys in that section.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "browser-mcp-config-"));
const configPath = path.join(dir, "config.json");
process.env.CONFIG_PATH = configPath;
const { loadConfig } = await import("../dist/config.js");

const ENV_KEYS = ["PAGE_COLLECTOR", "PAGE_TTL_MS", "SCREENCAST_QUALITY", "SCREENCAST_MAX_WIDTH", "SCREENCAST_KEEP_MS"];

function withEnv(env, fn) {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  Object.assign(process.env, env);
  try {
    return fn();
  } finally {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

test("a PAGE_* or SCREENCAST_* env var keeps the file's other keys in that section", () => {
  fs.writeFileSync(configPath, JSON.stringify({ pages: { collector: "on" }, screencast: { quality: 30 } }));
  const config = withEnv({ PAGE_TTL_MS: "120000", SCREENCAST_KEEP_MS: "60000" }, () => loadConfig());

  assert.equal(config.pages.collector, "on");
  assert.equal(config.pages.ttlMs, 120000);
  assert.equal(config.screencast.quality, 30);
  assert.equal(config.screencast.keepMs, 60000);
});

test("env vars still win over the file's value for the same key", () => {
  fs.writeFileSync(configPath, JSON.stringify({ pages: { collector: "on", ttlMs: 600000 } }));
  const config = withEnv({ PAGE_COLLECTOR: "log" }, () => loadConfig());

  assert.equal(config.pages.collector, "log");
  assert.equal(config.pages.ttlMs, 600000);
});

test("updateConfig keeps the nested keys a partial omits, in memory and on disk", async () => {
  const { updateConfig, getConfig } = await import("../dist/config.js");
  fs.writeFileSync(
    configPath,
    JSON.stringify({ browser: { cdpPort: 9333, userDataDir: "/custom/profile", idleTtlMs: 0, viewport: { width: 1000, height: 600 } } })
  );
  withEnv({}, () => loadConfig());

  updateConfig({ browser: { defaultUrl: "https://example.test/", viewport: { width: 1400 } } });

  for (const { browser } of [getConfig(), JSON.parse(fs.readFileSync(configPath, "utf-8"))]) {
    assert.equal(browser.defaultUrl, "https://example.test/");
    assert.equal(browser.cdpPort, 9333);
    assert.equal(browser.userDataDir, "/custom/profile");
    assert.equal(browser.idleTtlMs, 0);
    assert.deepEqual(browser.viewport, { width: 1400, height: 600 });
  }
});
