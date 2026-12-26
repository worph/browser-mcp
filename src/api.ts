import express, { Request, Response, NextFunction } from "express";
import fs from "fs";
import path from "path";
import http from "http";
import { z } from "zod";
import { createProxyMiddleware } from "http-proxy-middleware";
import { getConfig, updateConfig } from "./config";
import { MCPServer } from "./mcp-server";
import { BrowserClient, PageGoneError } from "./browser-client";
import { ChromeManager } from "./chrome-manager";
import { PageRegistry } from "./page-registry";
import { elementBounds, ScreencastHub, type InputMessage } from "./screencast";
import { WebSocketServer } from "ws";
import { accessOptionsFromEnv, checkAccess, queryToken, refuseUpgrade, TOKEN_COOKIE } from "./auth";

const startedAt = Date.now();

export function createApp(
  mcpServer: MCPServer,
  browserClient: BrowserClient,
  chrome: ChromeManager,
  pages: PageRegistry,
  screencast: ScreencastHub
): { app: express.Application; attachWebSocket: (server: http.Server) => void } {
  const app = express();

  // Access control: see ./auth. Ahead of every route, static files included,
  // because the browser behind this holds the logins. /api/health stays open
  // for the container healthcheck and exposes no browser control.
  const access = accessOptionsFromEnv(getConfig().hostname);
  if (!access.token) {
    console.warn("AUTH_TOKEN is not set: only requests addressed to localhost or ALLOWED_HOSTS are served");
  }
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.path === "/api/health") return next();
    const refused = checkAccess(req, access);
    if (refused) {
      res.status(refused).json({ error: refused === 401 ? "Unauthorized" : "Forbidden host" });
      return;
    }
    if (access.token && queryToken(req.url)) {
      res.cookie(TOKEN_COOKIE, access.token, { httpOnly: true, sameSite: "strict", path: "/" });
    }
    next();
  });

  const webDir = path.join(__dirname, "..", "web");
  app.use(express.static(webDir));

  // ── noVNC: proxy WebSocket to internal websockify ───────────────────────
  const vncProxy = createProxyMiddleware({
    target: "http://127.0.0.1:6080",
    // No `ws: true`: with it the proxy subscribes its own `upgrade` listener on
    // the first HTTP request, which would bypass the access check below.
    // Upgrades reach it only through attachWebSocket's guarded `.upgrade()`.
    changeOrigin: true,
    pathRewrite: { "^/vnc/websockify": "/" },
  });
  app.use("/vnc/websockify", vncProxy);

  // Serve noVNC static files
  app.use("/vnc", express.static("/usr/share/novnc"));

  // Mount MCP router BEFORE express.json() — it handles its own body parsing
  app.use("/mcp", mcpServer.createRouter());

  app.use(express.json());

  // ── Status & Info ──────────────────────────────────────────────────────

  /**
   * Health, as distinct from "the process is answering".
   *
   * `/api/status` proves this Node server is up, which is all the container
   * healthcheck used to ask — so a Chrome that exited on every launch attempt
   * reported healthy indefinitely. The distinction that matters is between a
   * browser stopped on purpose (the idle reaper did its job, perfectly
   * healthy) and one that cannot start at all.
   *
   * There is a third state, and until 2026-08-31 this endpoint could not see
   * it: a Chrome we still hold a process handle for that answers no CDP at
   * all. One box sat in it for eight days reporting `chrome: "running"` and
   * `healthy` while every call through the MCP surface timed out, and six
   * conformance audits were dispatched into it on the strength of that. So the
   * state is now confirmed against the CDP port rather than against the handle
   * (`stateAsync()`), `wedged` is a value this can return, and — like
   * `failing` — it answers 503, because the container healthcheck reads this
   * endpoint and a browser nothing can drive is not healthy.
   */
  app.get("/api/health", async (_req: Request, res: Response) => {
    const state = await chrome.stateAsync();
    const ok = state.chrome !== "failing" && state.chrome !== "wedged";
    res.status(ok ? 200 : 503).json({
      ok,
      node: "up",
      ...state,
      profileDir: chrome.profileDir,
      uptimeMs: Date.now() - startedAt,
    });
  });

  app.get("/api/status", async (_req: Request, res: Response) => {
    try {
      const status = await browserClient.getStatusAsync();
      res.json(status);
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  /** A tab that has gone is a refusal, never a quiet fallback onto another. */
  function fail(res: Response, err: unknown): void {
    if (err instanceof PageGoneError) {
      res.status(410).json({ error: err.message, pageId: err.pageId });
      return;
    }
    res.status(500).json({ error: String(err) });
  }

  // ── Tabs ───────────────────────────────────────────────────────────────
  //
  // A client that opens its own tab and says so is one the collector will not
  // surprise, and one that never has to guess whether "the current page" is
  // still its own. Everything here is optional: an action with no pageId
  // behaves exactly as it always did.

  app.post("/api/pages", async (req: Request, res: Response) => {
    try {
      const { owner, url } = req.body ?? {};
      const page = await browserClient.newPage(url);
      pages.track(page.pageId, owner ?? null, page.url, page.title);
      res.status(201).json(page);
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  app.get("/api/pages", async (_req: Request, res: Response) => {
    try {
      // Observe first so tabs other clients opened are folded in, then list —
      // `idleForMs` is what makes the answer readable at a glance.
      pages.observe(await browserClient.listTargets());
      res.json({ pages: pages.list() });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  /** "Someone is looking at this" — the one thing that outranks the collector. */
  app.post("/api/pages/:id/keep", (req: Request, res: Response) => {
    const ttlMs = Number(req.body?.ttlMs) || 15 * 60_000;
    const page = pages.keep(req.params.id, ttlMs);
    if (!page) {
      res.status(410).json({ error: `page "${req.params.id}" is no longer open` });
      return;
    }
    res.json({ pageId: page.pageId, keepUntil: page.keepUntil });
  });

  /**
   * Where an element is, in page coordinates.
   *
   * The viewer uses this to frame the captcha, or the composer, or the publish
   * button — which beats panning a 1280x800 desktop on a phone, and is only
   * answerable because this server drives the browser as well as showing it.
   */
  app.post("/api/pages/:id/frame", async (req: Request, res: Response) => {
    try {
      const { selector } = req.body ?? {};
      if (!selector) {
        res.status(400).json({ error: "selector is required" });
        return;
      }
      const page = await browserClient.pageFor(req.params.id);
      if (!page) {
        res.status(410).json({ error: `page "${req.params.id}" is no longer open` });
        return;
      }
      const box = await elementBounds(page, selector);
      if (!box) {
        res.status(404).json({ error: `nothing matches "${selector}" on that page` });
        return;
      }
      res.json(box);
    } catch (err) {
      fail(res, err);
    }
  });

  app.delete("/api/pages/:id", async (req: Request, res: Response) => {
    try {
      const closed = await browserClient.closePage(req.params.id);
      pages.forget(req.params.id);
      res.status(closed ? 200 : 410).json({ closed });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  app.get("/api/config", (_req: Request, res: Response) => {
    res.json(getConfig());
  });

  app.put("/api/config", (req: Request, res: Response) => {
    try {
      const updated = updateConfig(req.body);
      res.json(updated);
    } catch (err) {
      if (err instanceof z.ZodError) {
        res.status(400).json({ error: err.issues });
      } else {
        res.status(500).json({ error: String(err) });
      }
    }
  });

  // ── Browser Actions ─────────────────────────────────────────────────

  app.post("/api/navigate", async (req: Request, res: Response) => {
    try {
      const { url, waitUntil, pageId } = req.body;
      if (!url) {
        res.status(400).json({ error: "url is required" });
        return;
      }
      const result = await browserClient.navigate(url, waitUntil, pageId);
      res.json(result);
    } catch (err) {
      fail(res, err);
    }
  });

  app.post("/api/action", async (req: Request, res: Response) => {
    try {
      const { action, ...params } = req.body;
      let result: unknown;

      switch (action) {
        case "click":
          result = await browserClient.click(params.selector, params, params.pageId);
          break;
        case "hover":
          result = await browserClient.hover(params.selector, params.pageId);
          break;
        case "type":
          result = await browserClient.type(params.selector, params.text, params.delay, params.pageId);
          break;
        case "evaluate":
          result = await browserClient.evaluate(params.script, params.pageId);
          break;
        case "getText":
          result = await browserClient.getText(params.selector, params.pageId);
          break;
        case "waitFor":
          result = await browserClient.waitFor(params.selector, params, params.pageId);
          break;
        case "goBack":
          result = await browserClient.goBack();
          break;
        case "goForward":
          result = await browserClient.goForward();
          break;
        case "setViewport":
          result = await browserClient.setViewport(params.width, params.height);
          break;
        case "press":
          result = await browserClient.press(params.key, params.selector, params.pageId);
          break;
        case "exists":
          result = await browserClient.exists(params.selector, params.pageId);
          break;
        default:
          res.status(400).json({ error: `Unknown action: ${action}` });
          return;
      }

      res.json(result);
    } catch (err) {
      fail(res, err);
    }
  });

  app.get("/api/screenshot", async (req: Request, res: Response) => {
    try {
      const base64 = await browserClient.screenshot(
        typeof req.query.pageId === "string" ? req.query.pageId : undefined
      );
      const buffer = Buffer.from(base64, "base64");
      res.set("Content-Type", "image/png");
      res.send(buffer);
    } catch (err) {
      fail(res, err);
    }
  });

  app.get("/api/vnc-password", (_req: Request, res: Response) => {
    try {
      const password = fs.readFileSync("/tmp/.vnc_password", "utf-8").trim();
      res.json({ password });
    } catch {
      res.json({ password: "" });
    }
  });

  app.post("/api/evaluate", async (req: Request, res: Response) => {
    try {
      const { script, pageId } = req.body;
      if (!script) {
        res.status(400).json({ error: "script is required" });
        return;
      }
      const result = await browserClient.evaluate(script, pageId);
      res.json({ result });
    } catch (err) {
      fail(res, err);
    }
  });

  app.get("/api/console", (_req: Request, res: Response) => {
    const logs = browserClient.getConsoleLogs();
    res.json(logs);
  });

  // ── Cookies ─────────────────────────────────────────────────────────

  app.get("/api/cookies", async (_req: Request, res: Response) => {
    try {
      const cookies = await browserClient.getCookies();
      res.json(cookies);
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  app.post("/api/cookies", async (req: Request, res: Response) => {
    try {
      const result = await browserClient.setCookies(req.body.cookies || []);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  app.delete("/api/cookies", async (_req: Request, res: Response) => {
    try {
      const result = await browserClient.clearCookies();
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  // ── MCP Server Info ────────────────────────────────────────────────────

  app.get("/api/mcp-server-info", (_req: Request, res: Response) => {
    const config = getConfig();
    const baseUrl = `http://${config.hostname}:${config.port}/mcp`;
    const tools = mcpServer.getToolDefinitions().map((t) => ({
      name: t.name,
      description: t.description,
    }));
    res.json({
      httpUrl: baseUrl,
      tools,
      claudeConfig: {
        mcpServers: {
          "browser-mcp": {
            url: baseUrl,
          },
        },
      },
    });
  });

  // Fallback: serve index.html for any non-API route
  app.get("*", (req: Request, res: Response) => {
    if (!req.path.startsWith("/api") && !req.path.startsWith("/vnc")) {
      res.sendFile(path.join(webDir, "index.html"));
    } else {
      res.status(404).json({ error: "Not found" });
    }
  });

  // Error handler
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((err: Error & { type?: string }, req: Request, res: Response, _next: NextFunction) => {
    // Never the error object: a body that fails to parse is attached to it, and
    // quoted in its message and stack, passwords and cookies included. Those
    // errors carry a `type`, which says what went wrong without the content.
    console.error(`${req.method} ${req.path} failed: ${err.type ?? err.stack}`);
    res.status(500).json({ error: err.message });
  });

  // Attach WebSocket upgrade handler to the HTTP server
  /**
   * Frames out, input in, on one socket per watcher.
   *
   * One socket rather than a stream plus an input endpoint: input has to stay
   * ordered, and a round trip per mouse-move would be absurd.
   */
  const screencastSockets = new WebSocketServer({ noServer: true });
  const SCREENCAST_PATH = /^\/api\/pages\/([^/?]+)\/screencast/;

  function attachWebSocket(server: http.Server): void {
    server.on("upgrade", (req, socket, head) => {
      // Node hands the raw socket over with no listener of its own, so a client
      // that resets the connection would otherwise take the server down.
      socket.on("error", (err) => {
        console.warn("WebSocket upgrade socket error:", err.message);
      });

      const refused = checkAccess(req, access);
      if (refused) {
        refuseUpgrade(socket, refused);
        return;
      }

      if (req.url?.startsWith("/vnc/websockify")) {
        (vncProxy as any).upgrade(req, socket, head);
        return;
      }

      const match = req.url ? SCREENCAST_PATH.exec(req.url) : null;
      if (!match) {
        refuseUpgrade(socket, 404);
        return;
      }
      let pageId: string;
      try {
        pageId = decodeURIComponent(match[1]);
      } catch {
        refuseUpgrade(socket, 400);
        return;
      }

      screencastSockets.handleUpgrade(req, socket, head, (ws) => {
        /**
         * Listen *before* the awaits below, and queue.
         *
         * Resolving the tab and starting the stream take a moment, and a client
         * says its first words the instant the socket opens — the viewport it
         * wants, the keystroke someone already typed. Registering the listener
         * after those awaits dropped every one of them on the floor, which from
         * the operator's side looks like a page that ignores you. Through a
         * proxy, where "open" fires at the proxy rather than here, it was not
         * even a race: those messages were always lost.
         */
        const pending: InputMessage[] = [];
        let deliver = (message: InputMessage) => {
          pending.push(message);
        };

        ws.on("message", (raw) => {
          let message: unknown;
          try {
            message = JSON.parse(String(raw));
          } catch {
            return;
          }
          if (typeof message !== "object" || message === null) return;
          if (typeof (message as { type?: unknown }).type !== "string") return;
          deliver(message as InputMessage);
        });

        // Also before the awaits: a protocol violation while the tab is being
        // resolved is an `error` event, fatal to the process if nobody listens.
        ws.on("error", (err) => {
          console.warn(`screencast socket error on ${pageId}:`, err.message);
        });

        void (async () => {
          try {
            const page = await browserClient.pageFor(pageId);
            if (!page) {
              // 410 in spirit: the tab has gone, and attaching to a different one
              // would show the watcher somebody else's work.
              ws.close(4410, `page "${pageId}" is no longer open`);
              return;
            }
            await screencast.subscribe(pageId, page, ws);
          } catch (err) {
            // Chrome could not be started or attached to, or it or the tab went
            // between resolving and attaching. Unhandled, this rejection would
            // take the whole server down.
            console.warn(`screencast attach failed on ${pageId}:`, err);
            ws.close(1011, "screencast could not start");
            return;
          }

          const send = (message: InputMessage) => {
            // Logged, not swallowed: input that silently fails to reach the
            // page looks exactly like a page that ignored you.
            void screencast.dispatch(pageId, message).catch((err) => {
              console.warn(`screencast input (${message.type}) failed on ${pageId}:`, err);
            });
          };

          deliver = send;
          for (const message of pending.splice(0)) send(message);
        })();
      });
    });
  }

  return { app, attachWebSocket };
}
