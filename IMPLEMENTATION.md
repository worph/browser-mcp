# Implementation Notes

## Stack

| Layer | Technology | Rationale |
|-------|-----------|-----------|
| Base image | Ubuntu 22.04 | Full control over installed packages, no unnecessary bloat |
| Display | Xvfb | Virtual framebuffer — no physical display or GPU needed |
| VNC | x11vnc + noVNC/websockify | Same pattern as appium-mcp, browser-accessible VNC |
| Browser | Chromium (headed) | Runs on DISPLAY=:99, visible through noVNC |
| Automation | Playwright (playwright-core) | Direct CDP connection, no separate driver process needed |
| API | Express | REST endpoints for programmatic control |
| MCP | @modelcontextprotocol/sdk | Streamable HTTP transport (stateless) for LLM agent integration |
| Process mgmt | supervisord | Manages all processes in single container |
| Language | TypeScript | Matches appium-mcp, type safety with Zod |

## Display Stack — Why It Works Without a Real Display

The container runs on headless servers with no GPU or display. The display chain is entirely software-based:

1. **Xvfb** creates a virtual X11 display (`:99`) backed by RAM — no hardware needed
2. **Chromium** launches in headed mode targeting `DISPLAY=:99` and renders into that virtual framebuffer
3. **x11vnc** connects to `:99` and serves it as a VNC stream
4. **noVNC + websockify** bridges VNC to WebSocket so users view it in a regular browser tab

No `/dev/kvm` required (unlike Android emulator). Chromium is a standard Linux process.

## Docker Build Plan

```dockerfile
FROM ubuntu:22.04

# System deps: Xvfb, x11vnc, noVNC, supervisord, Chromium deps
# Node.js 26 via NodeSource
# Playwright Chromium via: npx playwright-core install --with-deps chromium

# Multi-stage: builder for TypeScript compilation, final for runtime
```

### Key Packages to Install

**Display/VNC:**
- `xvfb` — virtual framebuffer
- `x11vnc` — VNC server that captures X display
- `novnc` + `websockify` — web-based VNC client
- `supervisor` — process manager

**Browser (via Playwright):**
- `playwright-core install --with-deps chromium` handles Chromium + all system library deps

**Node.js:**
- Node 26 via NodeSource APT repo

## Source Structure

```
browser-mcp/
├── Dockerfile
├── docker-compose.yml
├── package.json
├── tsconfig.json
├── config.example.json
├── supervisord.conf
├── web/                     # Web UI served at / (status, navigation, config, MCP info, noVNC)
└── src/
    ├── index.ts             # Entry point — starts Express + MCP
    ├── api.ts               # Express REST routes
    ├── auth.ts              # Access control: AUTH_TOKEN, ALLOWED_HOSTS
    ├── browser-client.ts    # Playwright attached to Chrome over CDP
    ├── chrome-manager.ts    # Spawns Chrome: lazy start, idle reaper
    ├── upstream-client.ts   # chrome-devtools-mcp child the MCP surface proxies to
    ├── page-registry.ts     # Tab ownership, keep, page collector
    ├── screencast.ts        # Per-tab live view over WebSocket
    ├── mcp-announce.ts      # Beacon UDP discovery responder
    ├── mcp-server.ts        # MCP Streamable HTTP endpoint, proxied upstream
    ├── config.ts            # Config loading and validation
    └── types.ts             # Shared types
```

## Node.js Dependencies

```json
{
  "dependencies": {
    "@modelcontextprotocol/sdk": "^1.32.2",
    "chrome-devtools-mcp": "1.17.0",
    "express": "^4.22.3",
    "http-proxy-middleware": "^3.0.11",
    "playwright-core": "^1.66.0",
    "ws": "^8.23.2",
    "zod": "^4.6.6"
  },
  "devDependencies": {
    "@types/express": "^4.17.21",
    "@types/node": "^20.10.0",
    "@types/ws": "^8.18.1",
    "ts-node-dev": "^2.0.0",
    "typescript": "^6.0.3"
  }
}
```

Using `playwright-core` (not `playwright`) — we only need the browser control API, not the test runner. `chrome-devtools-mcp` is the upstream the MCP surface proxies to; `http-proxy-middleware` proxies `/vnc/websockify` to websockify, and `ws` serves the screencast WebSocket.

The `pnpm.overrides` in package.json are security pins. `follow-redirects` is raised within its major. `rimraf>glob` forces glob 14 under rimraf@2.7.1, which ts-node-dev 2 (the `dev` script only) depends on. That clears the glob 7 advisories, but rimraf 2 was written for glob 7: its async API with a glob pattern throws `glob is not a function` under glob 14. This is acceptable only because ts-node-dev calls nothing but `rimraf.sync(compiledDir)` on a plain directory path, and glob 14 still provides `sync` and `hasMagic`. No override of `ts-node-dev>rimraf` works instead: rimraf 4 and 5 bring in glob 9 and 10, which are still vulnerable, and rimraf 6 has no `default` export, which ts-node-dev requires. Drop the override, and re-check this reasoning, whenever ts-node-dev is upgraded or replaced.

## Supervisord Programs

| Program | Command | Notes |
|---------|---------|-------|
| `xvfb` | `Xvfb :99 -screen 0 1280x720x24 -ac` | Virtual display at configured resolution |
| `x11vnc` | `x11vnc -display :99 -forever -shared -passwd <random> -rfbport 5900` | Captures display; password generated at start, served by `GET /api/vnc-password` |
| `websockify` | `websockify 6080 localhost:5900` | Bridges VNC to WebSocket; the Node server serves noVNC under `/vnc` and proxies `/vnc/websockify` to it |
| `fluxbox` | `fluxbox` | Window manager on `:99` |
| `browser-mcp` | `node /app/dist/index.js` | Express API + MCP server; spawns and owns Chrome (see below) |

## Browser Management (chrome-manager.ts, browser-client.ts)

Key design decisions:

- **Chrome is spawned by the Node process** (`chrome-manager.ts`), not by supervisord or Playwright — started lazily on first use and killed by an idle reaper after `IDLE_TTL_MS`; it respawns on next use
- **Playwright attaches over CDP** (`chromium.connectOverCDP`) to that shared Chrome for the REST surface
- **DISPLAY=:99** — environment variable set so Chromium renders to Xvfb
- **Launch flags**: `--remote-debugging-port` on `127.0.0.1`, `--no-sandbox` (running in container), `--disable-dev-shm-usage` (Docker /dev/shm is small by default)

```typescript
// Conceptual approach
const browser = await chromium.connectOverCDP(cdpUrl);  // Chrome spawned by ChromeManager
```

## MCP Server Design

Follow the same pattern as appium-mcp:
- Stateless Streamable HTTP transport on `/mcp` (shared Express server, `POST` only)
- Every `tools/list` and `tools/call` is proxied to a `chrome-devtools-mcp` child attached to the same Chrome
- Tool results (screenshots, console messages, ...) are chrome-devtools-mcp's `CallToolResult`, passed through verbatim

## API Design

The REST API is a separate Playwright surface for non-LLM consumers, not a mirror of the MCP tools:
- JSON request/response
- `GET /api/health` used as health check endpoint (the Dockerfile `HEALTHCHECK`)
- Screenshot endpoint returns PNG binary with `image/png` content type
- Error responses are generally `{ error: string }`. Navigate, action, evaluate and screenshot calls whose `pageId` has gone answer 410 with `{ error, pageId }`; an invalid `PUT /api/config` answers 400 with the array of zod issues as `error`

## Docker Compose

Abridged from `docker-compose.yml`:

```yaml
services:
  browser-mcp:
    build: .
    container_name: browser-mcp
    ports:
      # Loopback only. The browser holds the logins: set AUTH_TOKEN before exposing it.
      - "127.0.0.1:9746:9746"   # API + MCP + noVNC (under /vnc)
    shm_size: "2gb"   # Important: Chromium needs adequate shared memory
    environment:
      - VNC_RESOLUTION=1280x720x24
      - BEACON_DISCOVERY_PORT=${BEACON_DISCOVERY_PORT:-0}
    volumes:
      - chrome-profile:/data/chrome-profile
    restart: unless-stopped
    networks:
      - mcp-network
      - mcp-net

networks:
  mcp-network:
    external: true
  mcp-net:
    external: true

volumes:
  chrome-profile:
```

Note: `shm_size: '2gb'` is critical — Chromium uses `/dev/shm` for rendering and will crash or tab-crash with Docker's default 64MB.

## Port Assignments

| Port | Service | Notes |
|------|---------|-------|
| 6080 | websockify (internal) | Not published by the compose file — the Node server serves noVNC on 9746 under `/vnc` |
| 9746 | API + MCP + noVNC | Avoids conflict with appium-mcp (9745) |
| 5900 | VNC (internal) | Not exposed — websockify connects internally |
