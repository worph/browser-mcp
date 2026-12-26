import assert from "node:assert/strict";
import net from "node:net";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { WebSocket } from "ws";

delete process.env.AUTH_TOKEN;
const { createApp } = await import("../dist/api.js");

/**
 * The upgrade path runs in plain event listeners, outside Express's error
 * handling: anything thrown or left unhandled there ends the whole server.
 */

async function serve(t, { browserClient = {}, screencast = {} } = {}) {
  const mcpServer = { createRouter: () => express.Router() };
  const { app, attachWebSocket } = createApp(mcpServer, browserClient, {}, {}, screencast);
  const server = app.listen(0, "127.0.0.1");
  attachWebSocket(server);
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return server.address().port;
}

/** Send a raw upgrade request; resolves with the reply once the server closes the socket. */
async function rawUpgrade(port, path) {
  const socket = net.connect(port, "127.0.0.1");
  let reply = "";
  socket.on("data", (chunk) => {
    reply += chunk;
  });
  socket.write(
    `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
      "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"
  );
  await once(socket, "close");
  return reply;
}

test("a malformed percent-escape in the page id is answered with 400", { timeout: 5000 }, async (t) => {
  const port = await serve(t);
  assert.match(await rawUpgrade(port, "/api/pages/%zz/screencast"), /^HTTP\/1\.1 400 /);
});

test("an upgrade to an unknown path is answered with 404 and closed", { timeout: 5000 }, async (t) => {
  const port = await serve(t);
  assert.match(await rawUpgrade(port, "/nothing"), /^HTTP\/1\.1 404 /);
});

test("a screencast of a gone tab is closed with 4410", { timeout: 5000 }, async (t) => {
  const port = await serve(t, { browserClient: { pageFor: async () => undefined } });

  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/pages/p1/screencast`);
  const [code] = await once(ws, "close");
  assert.equal(code, 4410);
});

test("a screencast whose tab cannot be resolved is closed with 1011, not as a gone tab", { timeout: 5000 }, async (t) => {
  const port = await serve(t, {
    browserClient: {
      pageFor: async () => {
        throw new Error("Could not attach to Chrome");
      },
    },
  });

  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/pages/p1/screencast`);
  const [code, reason] = await once(ws, "close");
  assert.equal(code, 1011);
  assert.equal(String(reason), "screencast could not start");
});

test("an invalid frame while the tab is still being resolved only closes that socket", { timeout: 5000 }, async (t) => {
  let resolvePage;
  const page = new Promise((resolve) => {
    resolvePage = resolve;
  });
  const port = await serve(t, { browserClient: { pageFor: () => page } });

  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/pages/p1/screencast`);
  await once(ws, "open");
  // A masked, empty text frame with RSV2 and RSV3 set.
  ws._socket.write(Buffer.from([0xb1, 0x80, 0, 0, 0, 0]));
  const [code] = await once(ws, "close");
  assert.equal(code, 1002);
  resolvePage(undefined);
});

test("messages that are not objects with a string type are ignored", { timeout: 5000 }, async (t) => {
  const dispatched = [];
  let gotOne;
  const delivered = new Promise((resolve) => {
    gotOne = resolve;
  });
  const port = await serve(t, {
    browserClient: { pageFor: async () => ({}) },
    screencast: {
      subscribe: async () => {},
      dispatch: async (_pageId, message) => {
        dispatched.push(message);
        if (message?.type === "text") gotOne();
      },
    },
  });

  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/pages/p1/screencast`);
  await once(ws, "open");
  for (const raw of ["null", "1", "[]", '{"type":5}', '{"type":"text","text":"hi"}']) ws.send(raw);
  await delivered;
  assert.deepEqual(dispatched, [{ type: "text", text: "hi" }]);
  ws.terminate();
});
