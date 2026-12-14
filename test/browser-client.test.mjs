import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { BrowserClient, PageGoneError } from "../dist/browser-client.js";

/**
 * Tab addressing, against fake pages — no browser.
 *
 * The browser is shared: other clients open and close tabs on it. An action
 * addressed to a tab that has gone must refuse, never land on whatever tab
 * happens to be current, and a working page closed under us must be
 * re-resolved rather than used as a dead handle.
 */

function fakePage(targetId, { closed = false } = {}) {
  const evaluated = [];
  return {
    targetId,
    evaluated,
    isClosed: () => closed,
    evaluate: async (script) => {
      evaluated.push(script);
      return targetId;
    },
    on: () => {},
    url: () => "about:blank",
  };
}

function fakeContext(pages) {
  return {
    pages: () => pages,
    newPage: async () => {
      throw new Error("no new page expected");
    },
    newCDPSession: async (page) => ({
      send: async (method) => {
        assert.equal(method, "Target.getTargetInfo");
        return { targetInfo: { targetId: page.targetId } };
      },
      detach: async () => {},
    }),
  };
}

/** A client already attached to a fake browser; launch() is a recorded no-op. */
function attachedClient({ page, pages }) {
  const client = new BrowserClient({ ensureRunning: async () => {} });
  const launches = [];
  client.browser = { isConnected: () => true, close: async () => {} };
  client.context = fakeContext(pages);
  client.page = page;
  client.launch = async () => {
    launches.push(true);
  };
  return { client, launches };
}

test("an unknown pageId is refused with PageGoneError, never run on the current page", async () => {
  const current = fakePage("current");
  const other = fakePage("other");
  const { client } = attachedClient({ page: current, pages: [current, other] });

  await assert.rejects(client.evaluate("1", "nope"), (err) => {
    assert.ok(err instanceof PageGoneError);
    assert.equal(err.pageId, "nope");
    return true;
  });
  assert.equal(current.evaluated.length, 0, "must not fall back to the current page");
  assert.equal(other.evaluated.length, 0);
});

test("a closed tab with the addressed id is gone too", async () => {
  const current = fakePage("current");
  const closed = fakePage("mine", { closed: true });
  const { client } = attachedClient({ page: current, pages: [current, closed] });

  await assert.rejects(client.evaluate("1", "mine"), PageGoneError);
  assert.equal(current.evaluated.length, 0);
  assert.equal(closed.evaluated.length, 0);
});

test("a known pageId acts on that tab, not the current one", async () => {
  const current = fakePage("current");
  const mine = fakePage("mine");
  const { client } = attachedClient({ page: current, pages: [current, mine] });

  assert.equal(await client.evaluate("1", "mine"), "mine");
  assert.equal(mine.evaluated.length, 1);
  assert.equal(current.evaluated.length, 0);
});

test("a closed working page is re-resolved through launch() before the action runs", async () => {
  const dead = fakePage("dead", { closed: true });
  const fresh = fakePage("fresh");
  const { client, launches } = attachedClient({ page: dead, pages: [] });
  client.launch = async () => {
    launches.push(true);
    client.page = fresh;
  };

  assert.equal(await client.evaluate("1"), "fresh");
  assert.equal(launches.length, 1, "launch() must run when the working page is closed");
  assert.equal(dead.evaluated.length, 0, "must not act on a dead handle");
  assert.equal(fresh.evaluated.length, 1);
});

/**
 * Script dialects. Playwright evaluates a string as an expression, so before
 * 1.1 `() => document.title` came back as a function object — i.e. a silent
 * `undefined`. This page really runs the string it is handed, in a context
 * with a fake `document`, and awaits the result as Playwright would.
 */
function scriptPage(targetId = "script") {
  const page = fakePage(targetId);
  page.evaluate = async (script) => {
    page.evaluated.push(script);
    return await vm.runInNewContext(script, { document: { title: "T" } });
  };
  return page;
}

test("evaluate runs a function-declaration script and returns its value", async () => {
  const page = scriptPage();
  const { client } = attachedClient({ page, pages: [page] });

  assert.equal(await client.evaluate("() => document.title"), "T");
});

test("evaluate still returns the value of a plain expression", async () => {
  const page = scriptPage();
  const { client } = attachedClient({ page, pages: [page] });

  assert.equal(await client.evaluate("document.title"), "T");
});

test("evaluate awaits an async function script", async () => {
  const page = scriptPage();
  const { client } = attachedClient({ page, pages: [page] });

  assert.equal(await client.evaluate("async () => 1"), 1);
});
