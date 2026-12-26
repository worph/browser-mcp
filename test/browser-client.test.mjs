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
  const activity = { begun: 0, ended: 0 };
  const client = new BrowserClient({
    ensureRunning: async () => {},
    beginCall: () => activity.begun++,
    endCall: () => activity.ended++,
  });
  const launches = [];
  client.browser = { isConnected: () => true, close: async () => {} };
  client.context = fakeContext(pages);
  client.page = page;
  client.launch = async () => {
    launches.push(true);
  };
  return { client, launches, activity };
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

/**
 * navigate(): a goto that rejects because the app redirected away is arrival;
 * any other rejection is a navigation that did not happen. The title is
 * metadata and never fails the call. Nothing here sleeps: the waits are stubs.
 */
function navPage({ gotoError, titles = ["Title"], landedAt = "https://app.example/login" } = {}) {
  const page = fakePage("nav");
  const calls = { goto: [], waitForLoadState: [], waitForTimeout: [], title: 0 };
  page.calls = calls;
  page.url = () => landedAt;
  page.goto = async (url, opts) => {
    calls.goto.push([url, opts]);
    if (gotoError) throw gotoError;
  };
  page.waitForLoadState = async (state) => {
    calls.waitForLoadState.push(state);
  };
  page.waitForTimeout = async (ms) => {
    calls.waitForTimeout.push(ms);
  };
  page.title = async () => {
    const next = titles[calls.title++];
    if (next instanceof Error) throw next;
    return next;
  };
  return page;
}

for (const message of [
  "page.goto: net::ERR_ABORTED at https://app.example/",
  'page.goto: Navigation to "https://app.example/" is interrupted by another navigation to "https://app.example/login"',
]) {
  test(`navigate treats a redirect-away rejection as arrival: ${message.slice(0, 40)}`, async () => {
    const page = navPage({ gotoError: new Error(message) });
    const { client } = attachedClient({ page, pages: [page] });

    const result = await client.navigate("https://app.example/");
    assert.deepEqual(result, { url: "https://app.example/login", title: "Title" });
    assert.deepEqual(page.calls.waitForLoadState, ["load"], "waits for the page it was redirected to");
  });
}

test("navigate reports a DNS failure instead of forgiving it", async () => {
  const dns = new Error("page.goto: net::ERR_NAME_NOT_RESOLVED at https://nope.invalid/");
  const page = navPage({ gotoError: dns });
  const { client } = attachedClient({ page, pages: [page] });

  await assert.rejects(client.navigate("https://nope.invalid/"), (err) => err === dns);
  assert.equal(page.calls.title, 0, "no result is built for a navigation that did not happen");
});

test("navigate reports a timeout instead of forgiving it", async () => {
  const timeout = new Error("page.goto: Timeout 30000ms exceeded.");
  const page = navPage({ gotoError: timeout });
  const { client } = attachedClient({ page, pages: [page] });

  await assert.rejects(client.navigate("https://slow.example/"), (err) => err === timeout);
});

test("navigate retries a title read that throws once", async () => {
  const page = navPage({ titles: [new Error("Execution context was destroyed"), "Login"] });
  const { client } = attachedClient({ page, pages: [page] });

  assert.deepEqual(await client.navigate("https://app.example/"), { url: "https://app.example/login", title: "Login" });
  assert.equal(page.calls.title, 2);
  assert.equal(page.calls.waitForTimeout.length, 1);
});

test("navigate returns an empty title rather than failing when the title read keeps throwing", async () => {
  const destroyed = new Error("Execution context was destroyed");
  const page = navPage({ titles: [destroyed, destroyed, destroyed] });
  const { client } = attachedClient({ page, pages: [page] });

  assert.deepEqual(await client.navigate("https://app.example/", "domcontentloaded"), { url: "https://app.example/login", title: "" });
  assert.equal(page.calls.title, 2, "one retry, then give up");
  assert.deepEqual(page.calls.goto, [["https://app.example/", { waitUntil: "domcontentloaded" }]]);
});

/** A page whose main thread is stuck answers neither title() nor evaluate(). */
function stuckPage() {
  const page = fakePage("stuck");
  page.titleReads = 0;
  page.title = () => {
    page.titleReads++;
    return new Promise(() => {});
  };
  page.evaluate = () => new Promise(() => {});
  return page;
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("status answers with a null title when the page is stuck, sharing one title read", { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const page = stuckPage();
  const { client } = attachedClient({ page, pages: [page] });

  const polls = [client.getStatusAsync(), client.getStatusAsync()];
  await settle();
  t.mock.timers.tick(5_000);
  for (const status of await Promise.all(polls)) {
    assert.equal(status.running, true);
    assert.equal(status.title, null);
  }
  assert.equal(page.titleReads, 1);
});

test("evaluate rejects when the script never settles", { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const page = stuckPage();
  const { client } = attachedClient({ page, pages: [page] });

  const rejected = assert.rejects(client.evaluate("new Promise(() => {})"), /evaluate timed out/);
  await settle();
  t.mock.timers.tick(120_000);
  await rejected;
});

/**
 * The idle reaper only spares a Chrome it knows is in use, and launch() reports
 * nothing once attached: each operation has to say so itself.
 */
test("an action on an attached browser is held as activity until it settles", async () => {
  const page = fakePage("current");
  const { client, activity } = attachedClient({ page, pages: [page] });
  let finish;
  page.evaluate = () => new Promise((resolve) => (finish = resolve));

  const running = client.evaluate("1");
  await settle();
  assert.deepEqual(activity, { begun: 1, ended: 0 });
  finish(1);
  await running;
  assert.deepEqual(activity, { begun: 1, ended: 1 });

  await assert.rejects(client.evaluate("1", "nope"), PageGoneError);
  assert.deepEqual(activity, { begun: 2, ended: 2 }, "a failed action releases its hold");
});

test("tab and cookie operations count as activity", async () => {
  const page = fakePage("current");
  page.close = async () => {};
  page.title = async () => "T";
  const { client, activity } = attachedClient({ page, pages: [page] });
  Object.assign(client.context, {
    newPage: async () => page,
    cookies: async () => [],
    addCookies: async () => {},
    clearCookies: async () => {},
  });

  await client.newPage();
  await client.pageFor("current");
  await client.closePage("current");
  await client.getCookies();
  await client.setCookies([]);
  await client.clearCookies();
  assert.deepEqual(activity, { begun: 6, ended: 6 });
});

test("status polls and the page collector do not count as activity", async () => {
  const page = fakePage("current");
  page.close = async () => {};
  page.title = async () => "T";
  const { client, activity } = attachedClient({ page, pages: [page] });

  await client.getStatusAsync();
  assert.equal(await client.collectPage("current"), true);
  assert.deepEqual(activity, { begun: 0, ended: 0 });
});

test("a call that never settles stops holding off the reaper", { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const page = fakePage("stuck");
  page.locator = () => ({ count: () => new Promise(() => {}) });
  const { client, activity } = attachedClient({ page, pages: [page] });

  void client.exists("#x");
  await settle();
  assert.deepEqual(activity, { begun: 1, ended: 0 });
  t.mock.timers.tick(10 * 60_000);
  assert.deepEqual(activity, { begun: 1, ended: 1 });
});
