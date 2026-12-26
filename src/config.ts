import fs from "fs";
import path from "path";
import { AppConfig, AppConfigSchema } from "./types";

const CONFIG_PATH = process.env.CONFIG_PATH || path.join(process.cwd(), "config.json");

let _config: AppConfig = AppConfigSchema.parse({});

export function getConfig(): AppConfig {
  return _config;
}

type SectionOverrides = Record<string, Record<string, unknown>>;

const int = (value: string): number => parseInt(value, 10);
const str = (value: string): string => value;

/** Environment variables that override one key of a config section. */
const ENV_OVERRIDES: { env: string; section: string; key: string; parse: (value: string) => unknown }[] = [
  { env: "BROWSER_DEFAULT_URL", section: "browser", key: "defaultUrl", parse: str },
  { env: "CDP_PORT", section: "browser", key: "cdpPort", parse: int },
  { env: "CHROME_EXECUTABLE_PATH", section: "browser", key: "chromeExecutablePath", parse: str },
  { env: "IDLE_TTL_MS", section: "browser", key: "idleTtlMs", parse: int },
  { env: "CHROME_USER_DATA_DIR", section: "browser", key: "userDataDir", parse: str },
  { env: "CHROME_DEVICE_SCALE_FACTOR", section: "browser", key: "deviceScaleFactor", parse: Number },
  { env: "PAGE_COLLECTOR", section: "pages", key: "collector", parse: str },
  { env: "PAGE_TTL_MS", section: "pages", key: "ttlMs", parse: int },
  { env: "SCREENCAST_QUALITY", section: "screencast", key: "quality", parse: int },
  { env: "SCREENCAST_MAX_WIDTH", section: "screencast", key: "maxWidth", parse: int },
  { env: "SCREENCAST_KEEP_MS", section: "screencast", key: "keepMs", parse: int },
  { env: "VNC_RESOLUTION", section: "vnc", key: "resolution", parse: str },
];

const OVERRIDABLE_SECTIONS = [...new Set(ENV_OVERRIDES.map((o) => o.section))];

/** Per-section overrides from the environment; sections with no variable set are absent. */
function readEnvOverrides(): SectionOverrides {
  const sections: SectionOverrides = {};
  for (const { env, section, key, parse } of ENV_OVERRIDES) {
    const value = process.env[env];
    if (!value) continue;
    sections[section] = { ...sections[section], [key]: parse(value) };
  }
  return sections;
}

export function loadConfig(): AppConfig {
  const sectionOverrides = readEnvOverrides();
  const envOverrides: Record<string, unknown> = {};

  if (process.env.PORT) {
    envOverrides.port = parseInt(process.env.PORT, 10);
  }
  Object.assign(envOverrides, sectionOverrides);

  if (!fs.existsSync(CONFIG_PATH)) {
    console.log(`Config file not found at ${CONFIG_PATH}, using defaults`);
    _config = AppConfigSchema.parse(envOverrides);
    return _config;
  }

  try {
    const raw = fs.readFileSync(CONFIG_PATH, "utf-8");
    const parsed = JSON.parse(raw);
    const merged: Record<string, unknown> = { ...parsed, ...envOverrides };
    for (const section of OVERRIDABLE_SECTIONS) {
      merged[section] = { ...(parsed[section] || {}), ...sectionOverrides[section] };
    }
    _config = AppConfigSchema.parse(merged);
    console.log(`Config loaded from ${CONFIG_PATH}`);
    return _config;
  } catch (err) {
    console.error("Failed to load config:", err);
    throw err;
  }
}

function saveConfig(config: AppConfig): void {
  _config = config;
  const dir = path.dirname(CONFIG_PATH);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), "utf-8");
  console.log(`Config saved to ${CONFIG_PATH}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * `partial` over `current`, section by section, so an omitted nested key keeps
 * its current value. Anything that is not an object replaces what was there and
 * is left for the schema to judge.
 */
function mergeConfig(current: unknown, partial: unknown): unknown {
  if (!isRecord(current) || !isRecord(partial)) return partial;
  const merged = { ...current };
  for (const [key, value] of Object.entries(partial)) {
    merged[key] = mergeConfig(current[key], value);
  }
  return merged;
}

export function updateConfig(partial: Partial<AppConfig>): AppConfig {
  const updated = AppConfigSchema.parse(mergeConfig(_config, partial));
  saveConfig(updated);
  return updated;
}
