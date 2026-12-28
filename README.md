# Browser MCP

A containerized browser environment exposing browser interaction as MCP tools, with a noVNC web viewer and REST API for programmatic control.

Inspired by appium-mcp — same architecture pattern, swapping the Android emulator for a headed Chromium browser.

## Architecture

```
┌─────────────────────────────────────────────┐
│  Docker Container (Ubuntu)                  │
│                                             │
│  supervisord                                │
│  ├── Xvfb :99            (virtual display)  │
│  ├── x11vnc              (VNC server)       │
│  ├── noVNC/websockify    (web VNC client)   │
│  ├── fluxbox             (window manager)   │
│  └── Node.js server                         │
│      ├── Express REST API     (:9746)       │
│      ├── MCP Streamable HTTP  (:9746/mcp)   │
│      ├── Playwright connection              │
│      └── Chromium (spawned on first use)    │
│                                             │
│  Port: 9746 (API + MCP + noVNC at /vnc)    │
└─────────────────────────────────────────────┘
```

## Features

- **noVNC Viewer** — Watch the browser live from any web browser at `/vnc/vnc_lite.html` on port 9746
- **REST API** — Programmatic browser control via HTTP endpoints
- **MCP Server** — Expose browser actions as Model Context Protocol tools for LLM agents
- **Headless server compatible** — Runs on any Linux server with no display, no GPU, no X11 forwarding required

## Quick Start

The compose file joins two external Docker networks, `mcp-network` and `mcp-net`. Compose does not
create external networks, so on a fresh host create them first (skip any that already exist):

```bash
docker network create mcp-network
docker network create mcp-net
docker compose up -d
```

- noVNC viewer: `http://localhost:9746/vnc/vnc_lite.html`
- API / MCP: `http://localhost:9746`

## API Endpoints

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/health` | Is Chrome up, idle, starting or failing to launch. What the container healthcheck asks |
| `GET` | `/api/status` | Current URL, title, viewport |
| `POST` | `/api/navigate` | Navigate to a URL |
| `POST` | `/api/action` | Perform click, hover, type, scroll actions |
| `GET` | `/api/screenshot` | Capture current page screenshot |
| `POST` | `/api/evaluate` | Execute JavaScript in page context |
| `GET` | `/api/console` | Retrieve console log entries |
| `GET` | `/api/cookies` | Get all cookies in the browser, for every site |
| `POST` | `/api/cookies` | Set cookies |
| `DELETE` | `/api/cookies` | Clear all cookies in the browser — **signs it out of every site** |
| `POST` | `/api/pages` | Open a tab of your own — `{ owner, url }` → `{ pageId }` |
| `GET` | `/api/pages` | Every tab Chrome has, with owner, idle time and any hold |
| `POST` | `/api/pages/:id/keep` | Hold a tab open — "a human is looking at this". Optional `{ ttlMs }`, default 15 min |
| `DELETE` | `/api/pages/:id` | Close a tab |
| `WS` | `/api/pages/:id/screencast` | Live view of one tab — JPEG frames out, input in |
| `POST` | `/api/pages/:id/frame` | `{ selector }` → that element's page-space bounds |
| `GET` | `/api/config` | Current configuration |
| `PUT` | `/api/config` | Update configuration — **rewrites `config.json` on disk** |
| `GET` | `/api/vnc-password` | The x11vnc password, generated at random on each start |
| `GET` | `/api/mcp-server-info` | MCP URL, tool names and a ready-made `mcpServers` client config |

### Watching one tab

`Page.startScreencast` is per *target*, so a live view shows the tab you asked for rather than
whichever window the X display happens to be showing. Frames arrive as binary WebSocket messages;
a small JSON text message carries the page size and scroll offset whenever they change, which is
what a client needs to turn a click on its canvas into a click on the page.

Input goes back over the same socket:

```json
{"type":"mouse","action":"mousePressed","x":640,"y":400}
{"type":"key","action":"char","key":"a","text":"a"}
{"type":"wheel","x":10,"y":10,"deltaX":0,"deltaY":240}
{"type":"text","text":"pasted in one operation"}
{"type":"touch","action":"touchStart","x":640,"y":400}
{"type":"viewport","width":390,"height":844,"deviceScaleFactor":2,"mobile":true}
```

The other `touch` actions are `touchMove` and `touchEnd`. `viewport` lays the page out for the
watcher's screen (`deviceScaleFactor` and `mobile` are optional); it changes the tab for everyone
watching it, and is cleared when the last watcher leaves.

Coordinates are in **page space** — the client scales them, because the server has no idea how big
anyone's canvas is and several people may be watching the same tab at once.

Watchers share one stream per tab, refcounted: a second viewer does not restart or disturb the
first, and the encode stops when the last one leaves. **A tab with a watcher is held against the
page collector** for `SCREENCAST_KEEP_MS`, renewed while connected — closing a page somebody is
reading is exactly what the ownership model exists to prevent.

`/frame` exists because this server drives the browser as well as showing it: ask where the captcha
or the composer is, and point the view at it. A remote desktop can never answer that question.

The `/api/action` actions `click`, `hover`, `type`, `evaluate`, `getText`, `waitFor`, `press` and
`exists` take an optional **`pageId`**, as do `/api/navigate`, `/api/evaluate` and
`/api/screenshot?pageId=`. Without one they drive the first tab, exactly as they always have. With
one they drive that tab, and answer **410** if it has gone rather than silently acting on somebody
else's page — this browser is shared, and the tab you opened is not necessarily the tab that is
first. `goBack`, `goForward`, `setViewport`, `/api/console` and `/api/cookies` take no `pageId`:
one sent with them is ignored. The first four act on the default page; `/api/cookies` acts on the
whole browser context, which every tab shares.

### Writing scripts for `/api/evaluate`

Both dialects work:

```js
() => document.title          // function declaration, as chrome-devtools-mcp takes
document.title                // bare expression
```

Before 1.1 only the second did. Playwright evaluates a *string* as an expression, so a function
declaration evaluated to a function object and came back as `undefined` — indistinguishable from an
empty result, with no error anywhere. The wrapper now invokes what it is given if it is callable.

## MCP Tools

`/mcp` exposes the tool surface of the bundled `chrome-devtools-mcp`, unchanged. Among its tools:

| Tool | Description |
|------|-------------|
| `list_pages` | List the open tabs, with the `pageId` most other tools require |
| `new_page` | Open a new tab and load a URL |
| `select_page` | Select a tab as the context for later calls |
| `navigate_page` | Go to a URL, or back, forward or reload |
| `take_snapshot` | Text snapshot of the page, giving each element the `uid` that `click` and `fill` take |
| `click` | Click an element by `uid` |
| `fill` | Fill an input or text area, or choose a `<select>` option, by `uid` |
| `type_text` | Type text into the focused input |
| `press_key` | Press a key or combination — `Enter`, `Escape`, `Control+V` |
| `wait_for` | Wait for any of a list of texts to appear |
| `take_screenshot` | Capture a screenshot of the page or an element |
| `evaluate_script` | Run JavaScript in the page |
| `resize_page` | Change the page dimensions |
| `list_console_messages` | List console messages since the last navigation |
| `list_network_requests` | List network requests since the last navigation |

`GET /api/mcp-server-info` returns the full live list.

## Configuration

### Environment

| Variable | Default | Effect |
|---|---|---|
| `PORT` | `9746` | HTTP port for the API and `/mcp` |
| `CONFIG_PATH` | `./config.json` | Where the config file is read from, and written to by `PUT /api/config` |
| `CDP_PORT` | `9222` | Chrome remote-debugging port, on `127.0.0.1` |
| `CHROME_EXECUTABLE_PATH` | *(auto)* | Chrome binary to spawn |
| `BROWSER_DEFAULT_URL` | `about:blank` | Page a fresh browser opens |
| `CHROME_USER_DATA_DIR` | `/data/chrome-profile` | Where logins live. **Mount this on a volume.** |
| `CHROME_DEVICE_SCALE_FACTOR` | `1` | `--force-device-scale-factor`. Above 1 renders larger, for a desktop watched through a viewer that scales it down. Read at launch. |
| `IDLE_TTL_MS` | `7200000` | Kill Chrome after this long with no activity. It respawns on next use. |
| `TOOL_CALL_TIMEOUT_MS` | `120000` | Hard timeout per MCP tool call; on expiry Chrome is restarted and the call retried |
| `CHROME_DEVTOOLS_MCP_CMD` | *(bundled)* | Command to run instead of the installed `chrome-devtools-mcp` |
| `PAGE_COLLECTOR` | `off` | `off` · `log` · `on` — see below |
| `PAGE_TTL_MS` | `1800000` | How long a tab sits unchanged before it may be collected |
| `SCREENCAST_QUALITY` | `60` | JPEG quality for live frames |
| `SCREENCAST_MAX_WIDTH` | `1280` | cap frame width — a retina page would otherwise stream 4x the pixels |
| `SCREENCAST_KEEP_MS` | `120000` | how long a watched tab is held against the collector |
| `VNC_RESOLUTION` | `1280x720x24` | Xvfb framebuffer |
| `AUTH_TOKEN` | unset | Bearer token required on every route except `/api/health` (`Authorization: Bearer …`, or open `/?token=…` once in a browser to set a cookie). **Set this before exposing the port beyond loopback** — the browser holds the logins |
| `ALLOWED_HOSTS` | `browsermcp` | Without `AUTH_TOKEN`, only requests whose `Host` is localhost, 127.0.0.1, `browser-mcp`, the configured hostname or one of these (comma-separated) are served — this blocks DNS rebinding |
| `BEACON_DISCOVERY_PORT` | `0` (off) | UDP port the beacon discovery responder listens on. **Beacon discovery is off unless you set this**; `9099` is the convention — see below |

### Why this is not headless

Chrome runs **headful on Xvfb**, and noVNC is still here. `--headless=new` is close to a real
browser but not identical, and destinations that care about automation can tell — which matters
when the point of the container is publishing to real sites. The display stays; it simply stopped
being the interface once screencast arrived. noVNC is now break-glass, for the things a per-tab
stream structurally cannot show: Chrome's own UI, native dialogs, a file picker.

> ⚠️ **Upgrading to the non-root image:** everything in the container, Chrome included, now runs as
> uid/gid `1000` instead of root. A profile written by an older image belongs to root, and Chrome
> cannot start on it until you change its owner. This applies to named volumes and bind mounts alike.
> With the compose file here, once:
>
> ```bash
> docker compose down
> docker compose build
> docker compose run --rm --no-deps --user root --entrypoint chown browser-mcp -R 1000:1000 /data/chrome-profile
> docker compose up -d
> ```
>
> For a bind mount, `sudo chown -R 1000:1000 <host directory>` does the same. Any other path you
> point `CHROME_USER_DATA_DIR` or `CONFIG_PATH` at must be writable by uid `1000` too. New named
> volumes need nothing; create a new bind-mount directory yourself and chown it before starting,
> because Docker creates a missing one as root.
>
> ⚠️ **Upgrading to 1.1.8:** the image no longer declares `VOLUME ["/data/chrome-profile"]`, so
> a deployment that mounts nothing there now gets a **cold profile on every container
> recreate**. That is the intended default — a consumer who never asked for persistence should
> not silently get a browser that remembers logins, and Touchstone's audit sidecar had exactly
> that from 2026-08-23 while its own store listing promised a cold start. If you *do* want the
> logins kept, mount the path, as the table above has always said: a named volume or a bind, and
> either one has always overridden the directive anyway.
>
> ⚠️ **Upgrading from 1.0:** the profile moved from `/tmp/chrome-profile` to
> `/data/chrome-profile`. If you were mounting the old path, either remount it at the new one or set
> `CHROME_USER_DATA_DIR=/tmp/chrome-profile`. Getting this wrong loses every login in the profile.
> `/tmp` was never the right home for the one durable thing in the container — it is tmpfs on some
> hosts.

### Collecting abandoned tabs

Nothing used to close a tab. The only cleanup was the whole-Chrome idle reaper, and because it
measures time since *any* activity, an instance in daily use never reaches it — so tabs accumulate
for the life of the container, at 50–300 MB of Chrome RSS each.

`PAGE_COLLECTOR` closes tabs that have sat unchanged for `PAGE_TTL_MS`:

- **`off`** (default) — today's behaviour exactly.
- **`log`** — names what it *would* close and closes nothing. Start here: it tells you whether an
  instance actually leaks before anything is removed from under a live session.
- **`on`** — collects.

It will never close the last remaining tab, never one inside an unexpired `keep`, and never one
whose URL or title has moved inside the TTL. A tab nobody registered is collectable once it is
observably idle, since those are the ones that leak — so **a client that wants its tab left alone
should open it through `POST /api/pages` and renew with `keep`.**

### File

Configuration via `config.json`:

```json
{
  "port": 9746,
  "hostname": "browsermcp",
  "browser": {
    "defaultUrl": "about:blank",
    "viewport": { "width": 1280, "height": 720 },
    "autoLaunch": false,
    "cdpPort": 9222,
    "idleTtlMs": 7200000
  },
  "vnc": {
    "resolution": "1280x720x24"
  }
}
```

The display size comes from the `VNC_RESOLUTION` environment variable; changing `vnc.resolution` in
the file does not resize it.

## Claude Code MCP Setup

Register browser-mcp as an MCP server in Claude Code so tools are available during conversations.

**User level (available in all projects):**
```bash
claude mcp add --scope user --transport http browser-mcp http://localhost:9746/mcp
```

**Project level (current project only):**
```bash
claude mcp add --scope project --transport http browser-mcp http://localhost:9746/mcp
```

> If calling from another container on the `mcp-network`, use the container name instead:
> ```bash
> claude mcp add --scope user --transport http browser-mcp http://browser-mcp:9746/mcp
> ```

### Beacon MCP discovery

**Off by default.** Set `BEACON_DISCOVERY_PORT=9099` to enable it.

When enabled, the container answers beacon discovery probes so an aggregator can find it without
being told where it is: it binds that UDP port on `0.0.0.0`, joins multicast `239.255.99.1`, and
replies to any `{"type":"discovery"}` datagram with its name, description, MCP port and full tool
manifest. It is purely reactive — nothing is broadcast unprompted.

A discovery request that carries `ack` gets an 8-byte reply instead — `BCNA` followed by the
big-endian FNV-1a 32-bit hash of the manifest — and the full manifest is sent only in answer to a
`{"type":"manifest"}` request. Requests without `ack` (an older Beacon) still get the full manifest.

Unset, `0`, or any non-positive value leaves it off: no socket is bound, no multicast group is
joined, and the server logs `Beacon discovery disabled` at startup. Everything else — the HTTP API,
`/mcp`, noVNC — is unaffected either way; clients configured with an explicit URL never needed
discovery. It defaults off because answering every probe on the network with the full tool surface
is a thing to opt into deliberately, not to inherit.

## Network

Connects to the shared `mcp-network` and `mcp-net` Docker networks for integration with other MCP services (mcp-aggregator, appium-mcp, etc.). Both are declared `external`, so they must exist before `docker compose up` — see Quick Start.
