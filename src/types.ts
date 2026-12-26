import { z } from "zod";

// ── Config Schemas ─────────────────────────────────────────────────────────

const BrowserConfigSchema = z.object({
  // Handed to Chrome as a bare command-line argument, where a leading dash (with
  // or without whitespace before it) would make it a switch instead of a page.
  defaultUrl: z.string().regex(/^(?!\s*-)/, "defaultUrl must not start with '-'").default("about:blank"),
  viewport: z.object({
    width: z.number().int().min(320).default(1280),
    height: z.number().int().min(240).default(720),
  }).prefault({}),
  // Pre-warm Chrome at boot (so noVNC shows a browser immediately). Default off
  // for lazy start — Chrome spawns on first MCP/REST use instead.
  autoLaunch: z.boolean().default(false),
  // CDP remote-debugging port of the shared Chrome launched by supervisord.
  // chrome-devtools-mcp attaches here for the MCP surface; Playwright
  // connectOverCDP attaches here for the REST/web-UI surface.
  cdpPort: z.number().int().min(1).max(65535).default(9222),
  // Path to the Chromium binary the ChromeManager launches. Empty → resolved at
  // runtime from the Playwright-installed Chromium.
  chromeExecutablePath: z.string().default(""),
  // Kill Chrome after this many ms of inactivity to reclaim RSS; it respawns on
  // the next MCP/REST use. Default 2h. Set 0 to disable the reaper.
  idleTtlMs: z.number().int().min(0).default(2 * 60 * 60 * 1000),
  // Where the profile lives: cookies, logins, everything worth keeping. Mount
  // it on a volume. It used to be /tmp/chrome-profile, which is the one
  // directory whose name means discardable — and tmpfs on some hosts.
  userDataDir: z.string().default("/data/chrome-profile"),
  // >1 renders everything larger instead of leaving a viewer to scale it down.
  // Read only at launch; the profile outlives the process, so a restart is cheap.
  deviceScaleFactor: z.number().min(0.5).max(4).default(1),
});

/**
 * Tabs the server did not open still cost memory. `off` keeps today's
 * behaviour exactly; `log` reports what it would close and closes nothing,
 * which is how you find out whether a busy instance actually leaks before
 * acting on it; `on` collects.
 */
const PageCollectorModeSchema = z.enum(["off", "log", "on"]);

const ScreencastConfigSchema = z.object({
  // Capped rather than native: a retina destination would otherwise stream
  // four times the pixels for no more legibility.
  quality: z.number().int().min(1).max(100).default(60),
  maxWidth: z.number().int().min(320).default(1280),
  maxHeight: z.number().int().min(240).default(1024),
  // A live viewer is the clearest possible sign a human is on a tab, so it
  // holds the tab against the collector for this long, renewed while connected.
  keepMs: z.number().int().min(10_000).default(120_000),
});

const PagesConfigSchema = z.object({
  collector: PageCollectorModeSchema.default("off"),
  // How long a tab must sit unchanged before it is fair game.
  ttlMs: z.number().int().min(60_000).default(30 * 60 * 1000),
});

const VncConfigSchema = z.object({
  resolution: z.string().default("1280x720x24"),
});

export const AppConfigSchema = z.object({
  port: z.number().int().min(1).max(65535).default(9746),
  hostname: z.string().default("browsermcp"),
  browser: BrowserConfigSchema.prefault({}),
  pages: PagesConfigSchema.prefault({}),
  screencast: ScreencastConfigSchema.prefault({}),
  vnc: VncConfigSchema.prefault({}),
});

export type AppConfig = z.infer<typeof AppConfigSchema>;

// ── Interfaces ─────────────────────────────────────────────────────────────

export interface BrowserStatus {
  running: boolean;
  url: string | null;
  title: string | null;
  viewport: { width: number; height: number } | null;
}

export interface ConsoleEntry {
  type: string;
  text: string;
  timestamp: number;
}
