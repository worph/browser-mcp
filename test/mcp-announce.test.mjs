import assert from "node:assert/strict";
import dgram from "node:dgram";
import test from "node:test";
import { createDiscoveryResponder } from "../dist/mcp-announce.js";

/**
 * Beacon discovery wire format, over real UDP on loopback.
 *
 * Shared with an external SDK (beacon/sdk/node/mcp-announce.js): an ack is
 * "BCNA" + FNV-1a 32-bit of the manifest, big-endian. Any drift — byte order,
 * offset basis, swapped branches — makes Beacon re-fetch or drop the server
 * without an error anywhere.
 */

/** Reference FNV-1a 32, written independently of the code under test. */
function fnv1a32(buf) {
  let h = 0x811c9dc5;
  for (const b of buf) {
    h ^= b;
    h = Number((BigInt(h) * 0x01000193n) & 0xffffffffn);
  }
  return h;
}

/** The responder joins a multicast group on bind; skip where that is impossible. */
const multicast = await new Promise((resolve) => {
  const s = dgram.createSocket({ type: "udp4", reuseAddr: true });
  s.on("error", () => resolve(false));
  s.bind(0, "0.0.0.0", () => {
    try {
      s.addMembership("239.255.99.1");
      resolve(true);
    } catch {
      resolve(false);
    } finally {
      s.close();
    }
  });
});
const skip = multicast ? false : "multicast membership unavailable here";

async function responder() {
  const socket = createDiscoveryResponder({
    name: "browser-mcp-test",
    description: "test",
    tools: [{ name: "navigate" }],
    port: 1234,
    listenPort: 0,
  });
  await new Promise((resolve) => socket.once("listening", resolve));
  return socket;
}

async function ask(port, message) {
  const client = dgram.createSocket("udp4");
  try {
    await new Promise((resolve) => client.bind(0, "127.0.0.1", resolve));
    const reply = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no reply")), 2000);
      client.once("message", (data) => {
        clearTimeout(timer);
        resolve(data);
      });
    });
    client.send(JSON.stringify(message), port, "127.0.0.1");
    return await reply;
  } finally {
    client.close();
  }
}

test("reference FNV-1a matches a known vector", () => {
  assert.equal(fnv1a32(Buffer.from("a")), 0xe40c292c);
  assert.equal(fnv1a32(Buffer.from("")), 0x811c9dc5);
});

test("{type: manifest} answers the full manifest", { skip }, async () => {
  const socket = await responder();
  try {
    const manifest = JSON.parse((await ask(socket.address().port, { type: "manifest" })).toString());
    assert.equal(manifest.type, "announce");
    assert.equal(manifest.name, "browser-mcp-test");
    assert.equal(manifest.port, 1234);
  } finally {
    socket.close();
  }
});

test("a discovery with ack answers BCNA + big-endian FNV-1a of the manifest", { skip }, async () => {
  const socket = await responder();
  try {
    const port = socket.address().port;
    const ack = await ask(port, { type: "discovery", ack: 1 });
    const manifest = await ask(port, { type: "manifest" });

    assert.equal(ack.length, 8);
    assert.equal(ack.subarray(0, 4).toString("ascii"), "BCNA");
    assert.equal(ack.readUInt32BE(4), fnv1a32(manifest));
  } finally {
    socket.close();
  }
});

test("a discovery without ack still answers the full manifest", { skip }, async () => {
  const socket = await responder();
  try {
    const port = socket.address().port;
    const reply = await ask(port, { type: "discovery" });
    const manifest = await ask(port, { type: "manifest" });

    assert.deepEqual(reply, manifest);
    assert.equal(JSON.parse(reply.toString()).type, "announce");
  } finally {
    socket.close();
  }
});

test("a host without multicast still answers unicast requests", async (t) => {
  t.mock.method(dgram.Socket.prototype, "addMembership", () => {
    throw new Error("addMembership ENODEV");
  });
  const socket = await responder();
  try {
    const manifest = JSON.parse((await ask(socket.address().port, { type: "manifest" })).toString());
    assert.equal(manifest.name, "browser-mcp-test");
  } finally {
    socket.close();
  }
});
