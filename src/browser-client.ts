import { chromium, Browser, BrowserContext, Page } from "playwright-core";
import { BrowserStatus, ConsoleEntry } from "./types";
import { getConfig } from "./config";
import { ChromeManager } from "./chrome-manager";

const MAX_CONSOLE_ENTRIES = 1000;

/**
 * Playwright gives `page.title()` and `page.evaluate()` no timeout of their own,
 * so a page stuck in a script loop would hold the caller for ever.
 */
const TITLE_TIMEOUT_MS = 5_000;
/** Same budget as the MCP surface's default TOOL_CALL_TIMEOUT_MS. */
const EVALUATE_TIMEOUT_MS = 120_000;
/**
 * How long one call may hold off the idle reaper. Some Playwright calls have no
 * timeout, so a stuck page would otherwise keep Chrome alive for ever.
 */
const MAX_CALL_HOLD_MS = 10 * 60_000;

/** Settle with `work`, or reject once `ms` have passed. */
async function withDeadline<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

function titleOf(page: Page): Promise<string> {
  return withDeadline(page.title(), TITLE_TIMEOUT_MS, "page title");
}

/** A `goto` rejection that means the app redirected away mid-load — see navigate(). */
function isRedirectedAway(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /interrupted by another navigation|net::ERR_ABORTED/i.test(message);
}

/** The addressed tab has gone. Distinct from a bad request, and never a fallback. */
export class PageGoneError extends Error {
  constructor(readonly pageId: string) {
    super(`page "${pageId}" is no longer open`);
    this.name = "PageGoneError";
  }
}

export class BrowserClient {
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private consoleLogs: ConsoleEntry[] = [];
  /** Playwright page → CDP target id. Weak so a closed tab is not held alive. */
  private readonly targetIds = new WeakMap<Page, string>();
  /** Pages that already feed `consoleLogs`, so a re-picked page is not listened to twice. */
  private readonly listenedPages = new WeakSet<Page>();
  /** Title reads the status route has in flight, shared so polling a stuck page does not pile them up. */
  private readonly statusTitles = new WeakMap<Page, Promise<string>>();
  /** The attach in flight, shared by concurrent callers so only one connection is opened. */
  private launching: Promise<void> | null = null;
  private chrome: ChromeManager;

  constructor(chrome: ChromeManager) {
    this.chrome = chrome;
  }

  /**
   * Count `work` as activity, so the idle reaper leaves Chrome alone meanwhile.
   *
   * For callers' operations only: status polls and the page collector must not
   * go through here, or they would keep an idle Chrome alive.
   */
  private async inUse<T>(work: () => Promise<T>): Promise<T> {
    let held = true;
    const release = () => {
      if (!held) return;
      held = false;
      this.chrome.endCall();
    };
    this.chrome.beginCall();
    const timer = setTimeout(release, MAX_CALL_HOLD_MS);
    timer.unref?.();
    try {
      return await work();
    } finally {
      clearTimeout(timer);
      release();
    }
  }

  async launch(): Promise<void> {
    if (this.browser?.isConnected()) return;
    this.launching ??= this.doLaunch().finally(() => {
      this.launching = null;
    });
    return this.launching;
  }

  private async doLaunch(): Promise<void> {
    // Drop a stale handle from a previous Chrome that has since gone away, so we
    // re-attach instead of early-returning on a dead reference.
    if (this.browser && !this.browser.isConnected()) {
      this.browser = null;
      this.context = null;
      this.page = null;
    }

    const config = getConfig();
    const cdpUrl = `http://127.0.0.1:${config.browser.cdpPort}`;

    // Make sure the shared Chrome is up (lazy start / wakes a reaped browser),
    // then attach over CDP. chrome-devtools-mcp drives the same browser, and
    // noVNC mirrors it.
    await this.chrome.ensureRunning();
    this.browser = await this.connectWithRetry(cdpUrl);

    // A normally-launched Chrome exposes a default browser context with an
    // initial page; reuse it so the REST/web-UI surface and the MCP surface
    // operate on the same tab the user sees in noVNC.
    this.context = this.browser.contexts()[0] ?? (await this.browser.newContext());
    this.page = this.context.pages()[0] ?? (await this.context.newPage());
    this.setupConsoleListener();

    const defaultUrl = config.browser.defaultUrl;
    if (defaultUrl && defaultUrl !== "about:blank" && this.page.url() === "about:blank") {
      // Best-effort: an unreachable default URL must not fail the attach itself.
      await this.page.goto(defaultUrl).catch((err) => {
        console.warn(`Could not open default URL ${defaultUrl}:`, err instanceof Error ? err.message : err);
      });
    }

    console.log(`Browser attached over CDP at ${cdpUrl}`);
  }

  // ── Tabs ───────────────────────────────────────────────────────────────

  /**
   * Chrome's own view of what is open.
   *
   * Read over CDP's HTTP endpoint rather than from Playwright, because it sees
   * every tab — including the ones `chrome-devtools-mcp` opened, which are
   * exactly the ones that leak and which Playwright's context would only show
   * us if we happened to be attached when they appeared.
   */
  async listTargets(): Promise<Array<{ pageId: string; url: string; title: string }>> {
    const { browser } = getConfig();
    const res = await fetch(`http://127.0.0.1:${browser.cdpPort}/json/list`);
    const targets = (await res.json()) as Array<{ id: string; url: string; title: string; type: string }>;
    return targets
      .filter((t) => t.type === "page")
      .map((t) => ({ pageId: t.id, url: t.url, title: t.title }));
  }

  /** The CDP target id of a Playwright page. Cached — it never changes. */
  private async targetIdOf(page: Page): Promise<string> {
    const cached = this.targetIds.get(page);
    if (cached) return cached;
    const session = await this.context!.newCDPSession(page);
    try {
      const { targetInfo } = (await session.send("Target.getTargetInfo")) as {
        targetInfo: { targetId: string };
      };
      this.targetIds.set(page, targetInfo.targetId);
      return targetInfo.targetId;
    } finally {
      await session.detach().catch(() => {});
    }
  }

  /**
   * Resolve a tab by id.
   *
   * Answers undefined rather than falling back to the current page: acting on
   * the wrong tab because the intended one has gone is the failure this whole
   * addressing scheme exists to prevent.
   */
  private async pageById(pageId: string): Promise<Page | undefined> {
    await this.launch();
    for (const page of this.context!.pages()) {
      if (page.isClosed()) continue;
      if ((await this.targetIdOf(page)) === pageId) return page;
    }
    return undefined;
  }

  /**
   * Public resolution by id, for callers that need the page itself — the
   * screencast hub attaches a CDP session to it, and `/frame` measures it.
   */
  async pageFor(pageId: string): Promise<Page | undefined> {
    return this.inUse(() => this.pageById(pageId));
  }

  /** Open a tab of one's own, rather than sharing whatever is first. */
  async newPage(url?: string): Promise<{ pageId: string; url: string; title: string }> {
    return this.inUse(() => this.openPage(url));
  }

  private async openPage(url?: string): Promise<{ pageId: string; url: string; title: string }> {
    await this.launch();
    const page = await this.context!.newPage();
    if (url) {
      try {
        await page.goto(url);
      } catch (err) {
        // Same rule as navigate(): a redirect is arrival, anything else is a
        // navigation that did not happen and is reported — without leaking the tab.
        if (!isRedirectedAway(err)) {
          await page.close().catch(() => {});
          throw err;
        }
        await page.waitForLoadState("load").catch(() => undefined);
      }
    }
    return {
      pageId: await this.targetIdOf(page),
      url: page.url(),
      title: await titleOf(page).catch(() => ""),
    };
  }

  async closePage(pageId: string): Promise<boolean> {
    return this.inUse(() => this.collectPage(pageId));
  }

  /** Close a tab for the page collector: housekeeping, so not counted as activity. */
  async collectPage(pageId: string): Promise<boolean> {
    const page = await this.pageById(pageId);
    if (!page) return false;
    await page.close().catch((err) => {
      console.warn(`Could not close page ${pageId}:`, err instanceof Error ? err.message : err);
    });
    return true;
  }

  private async connectWithRetry(cdpUrl: string): Promise<Browser> {
    const maxAttempts = 30;
    let lastErr: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await chromium.connectOverCDP(cdpUrl);
      } catch (err) {
        lastErr = err;
        // Chrome may still be starting up under supervisord; back off and retry.
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
    throw new Error(
      `Could not attach to Chrome at ${cdpUrl} after ${maxAttempts} attempts: ${String(lastErr)}`
    );
  }

  async close(): Promise<void> {
    if (this.browser) {
      // Disconnect only — Chrome itself is owned by supervisord and stays up.
      await this.browser.close().catch(() => {});
      this.browser = null;
      this.context = null;
      this.page = null;
      this.consoleLogs = [];
      console.log("Browser detached");
    }
  }

  isRunning(): boolean {
    return this.browser !== null && this.browser.isConnected();
  }

  /** The page's title read, joining the one already in flight if there is one. */
  private statusTitle(page: Page): Promise<string> {
    let reading = this.statusTitles.get(page);
    if (!reading) {
      reading = page.title().finally(() => this.statusTitles.delete(page));
      this.statusTitles.set(page, reading);
    }
    return reading;
  }

  async getStatusAsync(): Promise<BrowserStatus> {
    if (!this.isRunning() || !this.page) {
      return { running: false, url: null, title: null, viewport: null };
    }
    const config = getConfig();
    let title: string | null = null;
    try {
      title = await withDeadline(this.statusTitle(this.page), TITLE_TIMEOUT_MS, "page title");
    } catch {
      // page may have navigated, or be too busy to answer
    }
    return {
      running: true,
      url: this.page.url(),
      title,
      viewport: config.browser.viewport,
    };
  }

  private setupConsoleListener(): void {
    if (!this.page || this.listenedPages.has(this.page)) return;
    this.listenedPages.add(this.page);
    this.page.on("console", (msg) => {
      this.consoleLogs.push({
        type: msg.type(),
        text: msg.text(),
        timestamp: Date.now(),
      });
      if (this.consoleLogs.length > MAX_CONSOLE_ENTRIES) {
        this.consoleLogs.shift();
      }
    });
  }

  /** Run a caller's action on a page, counted as activity for as long as it takes. */
  private async withPage<T>(fn: (page: Page) => Promise<T>, pageId?: string): Promise<T> {
    return this.inUse(() => this.runOnPage(fn, pageId));
  }

  /**
   * Run against the working page, re-resolving it if it has gone.
   *
   * The `isClosed()` check is not paranoia: this browser is shared, and
   * `chrome-devtools-mcp` opens and closes tabs on it. Without the check, a
   * client that closed our page left `this.page` pointing at a dead handle
   * forever — `launch()` early-returns while the browser is still connected,
   * so every later call threw until Chrome itself restarted.
   */
  private async runOnPage<T>(fn: (page: Page) => Promise<T>, pageId?: string): Promise<T> {
    if (pageId) {
      const page = await this.pageById(pageId);
      if (!page) throw new PageGoneError(pageId);
      return fn(page);
    }
    try {
      return await fn(await this.workingPage());
    } catch (err) {
      // Check if browser crashed
      if (!this.isRunning()) {
        console.warn("Browser crashed, relaunching...");
        this.browser = null;
        this.context = null;
        this.page = null;
        return await fn(await this.workingPage());
      }
      throw err;
    }
  }

  /**
   * The working page, attaching and re-picking as needed.
   *
   * `launch()` early-returns while the browser is still connected, so a tab
   * closed under us is not replaced by it: pick another open one (or open one)
   * here instead.
   */
  private async workingPage(): Promise<Page> {
    if (!this.page || this.page.isClosed() || !this.isRunning()) {
      this.page = null;
      await this.launch();
    }
    if (!this.page || this.page.isClosed()) {
      const context = this.context;
      if (!context) throw new Error("Browser not launched");
      this.page = context.pages().find((p) => !p.isClosed()) ?? (await context.newPage());
      this.setupConsoleListener();
    }
    return this.page;
  }

  // ── Actions ────────────────────────────────────────────────────────────

  /**
   * Go to a URL.
   *
   * The title is read defensively, and that is not paranoia. A single-page app
   * answers the navigation and *then* decides where it is really going: Docmost
   * serves the page, redirects to /login client-side, and destroys the
   * execution context underneath us. `page.title()` issued in that window
   * throws "Execution context was destroyed", and because it threw, the whole
   * call failed — a navigation that had in fact succeeded, reported as a 500,
   * intermittently, depending on which side of the redirect the read landed.
   *
   * The navigation is the result. The title is metadata about it, so it must
   * never be the reason the call fails: one retry once the context settles,
   * then an empty title rather than an error.
   */
  async navigate(url: string, waitUntil?: "load" | "domcontentloaded" | "networkidle", pageId?: string): Promise<{ url: string; title: string }> {
    return this.withPage(async (page) => {
      try {
        await page.goto(url, { waitUntil: waitUntil || "load" });
      } catch (err) {
        /**
         * The other half of the same race, and it wears two faces. When the app
         * redirects while Playwright is still waiting for the load it was asked
         * for, `goto` rejects either with "interrupted by another navigation" or
         * with `net::ERR_ABORTED` — Chrome cancelling the original request
         * because the page went somewhere else. Both mean the browser navigated,
         * to the place the app insisted on going. That is arrival, and the caller
         * finds out where by reading the url back.
         *
         * Only these are forgiven. A DNS failure, a refused connection or a
         * timeout is a navigation that did not happen, and must still be
         * reported as one. Nor does forgiving them assert that the right page is
         * up: every recipe opens with a `wait:` for something that only exists
         * there, which is the real check.
         */
        if (!isRedirectedAway(err)) throw err;
        await page.waitForLoadState("load").catch(() => undefined);
      }
      for (const attempt of [0, 1]) {
        try {
          return { url: page.url(), title: await titleOf(page) };
        } catch {
          if (attempt === 0) await page.waitForTimeout(1000);
        }
      }
      return { url: page.url(), title: "" };
    }, pageId);
  }

  async click(selector: string, options?: { button?: "left" | "right" | "middle"; clickCount?: number }, pageId?: string): Promise<{ success: true }> {
    return this.withPage(async (page) => {
      await page.click(selector, options);
      return { success: true as const };
    }, pageId);
  }

  /**
   * Move the pointer onto an element.
   *
   * Needed on its own, not just as part of `click`: row-level controls are
   * routinely `visibility: hidden` until their row is hovered, and Playwright
   * will not click what it cannot see. Hover the row, then click what appeared.
   */
  async hover(selector: string, pageId?: string): Promise<{ success: true }> {
    return this.withPage(async (page) => {
      await page.hover(selector);
      return { success: true as const };
    }, pageId);
  }

  async type(selector: string, text: string, delay?: number, pageId?: string): Promise<{ success: true }> {
    return this.withPage(async (page) => {
      await page.fill(selector, text);
      if (delay) {
        // If delay specified, use type() for key-by-key input
        await page.locator(selector).clear();
        await page.type(selector, text, { delay });
      }
      return { success: true as const };
    }, pageId);
  }

  async screenshot(pageId?: string): Promise<string> {
    return this.withPage(async (page) => {
      const buffer = await page.screenshot({ fullPage: false });
      return buffer.toString("base64");
    }, pageId);
  }

  /**
   * Evaluate a script in the page.
   *
   * Playwright treats a *string* as an expression, so `() => { ... }` used to
   * evaluate to a function object and come back as `undefined` — silently, and
   * indistinguishably from an empty result. `chrome-devtools-mcp`, driving the
   * same Chrome, takes the opposite dialect. Callers now get to write either:
   * the wrapper invokes what it is given if it turns out to be callable.
   */
  async evaluate(script: string, pageId?: string): Promise<unknown> {
    return this.withPage(async (page) => {
      const result: Promise<unknown> = page.evaluate(
        `(() => { const __f = (${script}); return typeof __f === "function" ? __f() : __f })()`
      );
      return await withDeadline(result, EVALUATE_TIMEOUT_MS, "evaluate");
    }, pageId);
  }

  /**
   * Is anything matching this selector on the page right now?
   *
   * Deliberately not a wait: presence is usually being tested for *absence*
   * (is the login form gone yet), and waiting for something that should not be
   * there adds its whole timeout to every healthy call.
   */
  async exists(selector: string, pageId?: string): Promise<{ exists: boolean }> {
    return this.withPage(async (page) => {
      const count = await page.locator(selector).count();
      return { exists: count > 0 };
    }, pageId);
  }

  /**
   * Press a key or a combination — `Enter`, `Escape`, `Control+V`.
   *
   * The primitive nothing else here could stand in for: real destinations
   * submit forms with Enter, close modals with Escape, and paste with Ctrl+V.
   * With a selector the element is focused first, which is what makes it
   * usable without a preceding click.
   */
  async press(key: string, selector?: string, pageId?: string): Promise<{ success: true }> {
    return this.withPage(async (page) => {
      if (selector) await page.locator(selector).focus();
      await page.keyboard.press(key);
      return { success: true as const };
    }, pageId);
  }

  async getText(selector: string, pageId?: string): Promise<{ text: string }> {
    return this.withPage(async (page) => {
      const text = await page.locator(selector).textContent() || "";
      return { text };
    }, pageId);
  }

  async waitFor(selector: string, options?: { state?: "attached" | "detached" | "visible" | "hidden"; timeout?: number }, pageId?: string): Promise<{ success: true }> {
    return this.withPage(async (page) => {
      await page.locator(selector).waitFor(options);
      return { success: true as const };
    }, pageId);
  }

  async goBack(): Promise<{ url: string; title: string }> {
    return this.withPage(async (page) => {
      await page.goBack();
      return { url: page.url(), title: await titleOf(page) };
    });
  }

  async goForward(): Promise<{ url: string; title: string }> {
    return this.withPage(async (page) => {
      await page.goForward();
      return { url: page.url(), title: await titleOf(page) };
    });
  }

  async setViewport(width: number, height: number): Promise<{ width: number; height: number }> {
    return this.withPage(async (page) => {
      await page.setViewportSize({ width, height });
      return { width, height };
    });
  }

  getConsoleLogs(): ConsoleEntry[] {
    return [...this.consoleLogs];
  }

  async getCookies(): Promise<unknown[]> {
    const context = this.context;
    if (!context) throw new Error("Browser not launched");
    return this.inUse(() => context.cookies());
  }

  async setCookies(cookies: Array<{
    name: string;
    value: string;
    url?: string;
    domain?: string;
    path?: string;
    expires?: number;
    httpOnly?: boolean;
    secure?: boolean;
    sameSite?: "Strict" | "Lax" | "None";
  }>): Promise<{ success: true }> {
    const context = this.context;
    if (!context) throw new Error("Browser not launched");
    await this.inUse(() => context.addCookies(cookies));
    return { success: true as const };
  }

  async clearCookies(): Promise<{ success: true }> {
    const context = this.context;
    if (!context) throw new Error("Browser not launched");
    await this.inUse(() => context.clearCookies());
    return { success: true as const };
  }
}
