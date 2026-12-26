import crypto from "crypto";
import type http from "http";
import type { Duplex } from "stream";

/**
 * Who may drive this browser.
 *
 * The browser behind this server holds the logins, so everything it exposes
 * (evaluate, cookies, the VNC password, /mcp) has to be guarded here rather
 * than left to whatever might sit in front of it.
 *
 * - With `AUTH_TOKEN` set, every request must carry it: as
 *   `Authorization: Bearer <token>`, as the `browser_mcp_token` cookie, or
 *   once as `?token=<token>` (which sets that cookie, so the web UI and
 *   noVNC work after you open `/?token=...`).
 * - Without it, only requests whose `Host` header names this machine are
 *   served (localhost, 127.0.0.1, ::1, the configured hostname, the compose
 *   container name, and anything in `ALLOWED_HOSTS`). That blocks DNS
 *   rebinding from a web page the operator happens to visit.
 */

export const TOKEN_COOKIE = "browser_mcp_token";

export interface AccessOptions {
  token: string;
  allowedHosts: string[];
}

export function accessOptionsFromEnv(hostname: string, env: NodeJS.ProcessEnv = process.env): AccessOptions {
  const extra = (env.ALLOWED_HOSTS || "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  return {
    token: env.AUTH_TOKEN || "",
    allowedHosts: ["localhost", "127.0.0.1", "::1", "browser-mcp", hostname.toLowerCase(), ...extra],
  };
}

/** The host part of a Host header, without port or IPv6 brackets. */
function hostOf(header: string | undefined): string {
  if (!header) return "";
  const h = header.trim().toLowerCase();
  if (h.startsWith("[")) {
    const end = h.indexOf("]");
    return end > 0 ? h.slice(1, end) : "";
  }
  return h.split(":")[0];
}

function sameSecret(a: string, b: string): boolean {
  const ha = crypto.createHash("sha256").update(a).digest();
  const hb = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function cookieToken(header: string | undefined): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === TOKEN_COOKIE) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim());
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

export function queryToken(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url, "http://localhost").searchParams.get("token") ?? undefined;
  } catch {
    return undefined;
  }
}

function presentedTokens(req: http.IncomingMessage): string[] {
  const found: string[] = [];
  const auth = req.headers.authorization;
  if (auth && /^bearer\s+/i.test(auth)) found.push(auth.replace(/^bearer\s+/i, "").trim());
  const cookie = cookieToken(req.headers.cookie);
  if (cookie) found.push(cookie);
  const query = queryToken(req.url);
  if (query) found.push(query);
  return found;
}

/** null when the request may proceed, otherwise the HTTP status to refuse it with. */
export function checkAccess(req: http.IncomingMessage, opts: AccessOptions): 401 | 403 | null {
  if (opts.token) {
    return presentedTokens(req).some((t) => sameSecret(t, opts.token)) ? null : 401;
  }
  return opts.allowedHosts.includes(hostOf(req.headers.host)) ? null : 403;
}

const REFUSALS = { 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found" } as const;

/** Refuse a WebSocket upgrade before anything is proxied or accepted. */
export function refuseUpgrade(socket: Duplex, status: keyof typeof REFUSALS): void {
  try {
    socket.write(`HTTP/1.1 ${status} ${REFUSALS[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } finally {
    socket.destroy();
  }
}
