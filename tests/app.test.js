import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import { Window } from "happy-dom";
import { ChatController } from "../public/js/chat.js";
import { messageText } from "../public/js/model.js";
import { updateTranscript } from "../public/js/render.js";
import { awaitWithSignal } from "../public/js/transport.js";
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function app(fetchAnswer) {
  const window = new Window({ url: "http://localhost:3000" });
  window.document.write(await readFile("public/index.html", "utf8"));
  globalThis.window = window;
  globalThis.document = window.document;
  let calls = 0;
  let receiveAuth;
  const deleted = [];
  const cloud = {
    onAuth: (fn) => {
      receiveAuth = fn;
      fn(null);
    },
    list: async () => [],
    remove: async (id) => deleted.push(id),
    logout: async () => receiveAuth(null),
  };
  const context = vm.createContext({
    window,
    document: window.document,
    ChatController,
    messageText,
    updateTranscript,
    awaitWithSignal,
    readAttachment: async () => {},
    connectCloud: async () => cloud,
    Intl,
    AbortSignal,
    TextDecoder,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (fn) => fn(),
    matchMedia: () => ({ matches: false }),
    fetch: async (...args) => {
      calls++;
      return fetchAnswer
        ? fetchAnswer(...args)
        : new Response(JSON.stringify({ text: "Complete answer" }));
    },
  });
  const script = (await readFile("public/script.js", "utf8")).replace(
    /^import .*;\n/gm,
    "",
  );
  vm.runInContext(script, context);
  await tick();
  return {
    window,
    document: window.document,
    context,
    deleted,
    calls: () => calls,
  };
}
test("composer submits once, clears only accepted drafts, and renders a complete reply", async () => {
  const a = await app(),
    input = a.document.getElementById("message-input");
  input.value = "Hello";
  input.dispatchEvent(new a.window.Event("input"));
  a.document
    .getElementById("chat-form")
    .dispatchEvent(new a.window.Event("submit", { cancelable: true }));
  await tick();
  assert.equal(a.calls(), 1);
  assert.equal(input.value, "");
  assert.match(
    a.document.getElementById("chat-history").textContent,
    /Complete answer/,
  );
  assert.equal(a.document.getElementById("send-button").disabled, false);
});
test("oversized input retains its draft and makes no API request", async () => {
  const a = await app(),
    input = a.document.getElementById("message-input");
  input.value = "x".repeat(4_000_100);
  input.dispatchEvent(new a.window.Event("input"));
  a.document
    .getElementById("chat-form")
    .dispatchEvent(new a.window.Event("submit", { cancelable: true }));
  await tick();
  assert.equal(a.calls(), 0);
  assert.equal(input.value.length, 4_000_100);
  assert.match(
    a.document.getElementById("error-text").textContent,
    /too large/,
  );
});
test("delete dialog can open and confirm repeatedly without stale button references", async () => {
  const a = await app();
  for (const id of ["first", "second"]) {
    vm.runInContext(`deleteChat({id:'${id}',title:'Test chat'})`, a.context);
    a.document
      .getElementById("action-form")
      .dispatchEvent(new a.window.Event("submit", { cancelable: true }));
    await tick();
    assert.equal(a.document.getElementById("action-modal").open, false);
  }
  assert.deepEqual(a.deleted, ["first", "second"]);
});
test("mobile sidebar opens and closes and has a visible menu control", async () => {
  const a = await app();
  a.document.getElementById("menu-button").click();
  assert.equal(
    a.document.getElementById("menu-button").getAttribute("aria-expanded"),
    "true",
  );
  assert.ok(a.document.getElementById("sidebar").classList.contains("open"));
  a.document.getElementById("close-sidebar").click();
  assert.equal(
    a.document.getElementById("menu-button").getAttribute("aria-expanded"),
    "false",
  );
});

test("stream renders transient text and Stop retains prior messages without a partial save", async () => {
  let stream,
    aborted = false;
  const a = await app((url, options) => {
    stream = new ReadableStream({
      start(controller) {
        options.signal.addEventListener("abort", () => {
          aborted = true;
          controller.error(new DOMException("Aborted", "AbortError"));
        });
        controller.enqueue(
          new TextEncoder().encode(
            '{"type":"delta","text":"Trans' + 'ient"}\n',
          ),
        );
      },
    });
    return new Response(stream, {
      headers: { "Content-Type": "application/x-ndjson" },
    });
  });
  const input = a.document.getElementById("message-input");
  input.value = "Hello";
  a.document
    .getElementById("chat-form")
    .dispatchEvent(new a.window.Event("submit", { cancelable: true }));
  await tick();
  await tick();
  assert.match(
    a.document.getElementById("chat-history").textContent,
    /Transient/,
  );
  assert.equal(
    a.document.getElementById("stop-button").classList.contains("hidden"),
    false,
  );
  a.document.getElementById("stop-button").click();
  await tick();
  await tick();
  assert.ok(aborted);
  assert.doesNotMatch(
    a.document.getElementById("chat-history").textContent,
    /Transient/,
  );
  assert.equal(vm.runInContext("chat.current.messages.length", a.context), 1);
  assert.equal(
    a.document.getElementById("stop-button").classList.contains("hidden"),
    true,
  );
});

test("NDJSON fragmented chunks, fallback resets, and final citations are handled", async () => {
  const events = [
    { type: "delta", text: "Discard this" },
    { type: "reset" },
    { type: "search", count: 1 },
    { type: "delta", text: "Real response" },
    {
      type: "done",
      data: {
        text: "Real response",
        sources: [{ title: "Source", url: "https://example.com" }],
      },
    },
  ];
  const wire = events.map((e) => JSON.stringify(e) + "\n").join("");
  const a = await app(
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            for (let i = 0; i < wire.length; i += 13)
              controller.enqueue(
                new TextEncoder().encode(wire.slice(i, i + 13)),
              );
            controller.close();
          },
        }),
        { headers: { "Content-Type": "application/x-ndjson" } },
      ),
  );
  a.document.getElementById("message-input").value = "Question";
  a.document
    .getElementById("chat-form")
    .dispatchEvent(new a.window.Event("submit", { cancelable: true }));
  await tick();
  await tick();
  assert.doesNotMatch(
    a.document.getElementById("chat-history").textContent,
    /Discard this/,
  );
  assert.match(
    a.document.getElementById("chat-history").textContent,
    /Real response/,
  );
  assert.match(
    a.document.getElementById("chat-history").textContent,
    /Sources/,
  );
  assert.equal(vm.runInContext("chat.current.messages.length", a.context), 2);
});

test("viewport sizing follows the visible area and does not break pinch zoom", async () => {
  const a = await app();
  const viewport = { height: 347.9, offsetTop: 17.8, scale: 1 };
  Object.defineProperty(a.window, "visualViewport", {
    configurable: true,
    value: viewport,
  });
  vm.runInContext("fitViewport()", a.context);
  const root = a.document.getElementById("app-wrapper");
  assert.equal(root.style.getPropertyValue("--app-height"), "347px");
  assert.equal(root.style.getPropertyValue("--app-top"), "17px");
  assert.equal(root.dataset.compact, "true");
  viewport.scale = 2;
  viewport.height = 170;
  vm.runInContext("fitViewport()", a.context);
  assert.equal(root.style.getPropertyValue("--app-height"), "347px");
  Object.assign(viewport, { scale: 1, height: 800, offsetTop: 0 });
  vm.runInContext("fitViewport()", a.context);
  assert.equal(root.style.getPropertyValue("--app-height"), "800px");
  assert.equal(root.dataset.compact, "false");
});

test("a complete answer commits immediately even if the socket and cancellation remain open", async () => {
  const a = await app(
    () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(
              new TextEncoder().encode(
                JSON.stringify({
                  type: "done",
                  data: { text: "Final answer" },
                }) + "\n",
              ),
            );
          },
          cancel() {
            return new Promise(() => {});
          },
        }),
        { headers: { "content-type": "application/x-ndjson" } },
      ),
  );
  a.document.getElementById("message-input").value = "Hi";
  a.document
    .getElementById("chat-form")
    .dispatchEvent(new a.window.Event("submit", { cancelable: true }));
  await tick();
  await tick();
  assert.equal(vm.runInContext("chat.current.busy", a.context), false);
  assert.match(
    a.document.getElementById("chat-history").textContent,
    /Final answer/,
  );
  assert.equal(vm.runInContext("chat.current.messages.length", a.context), 2);
});
test("terminal error with open socket releases composer, Retry retains the same turn without duplicates", async () => {
  let n = 0;
  const a = await app(
    () =>
      new Response(
        new ReadableStream({
          start(c) {
            const e =
              ++n === 1
                ? {
                    type: "error",
                    status: 429,
                    error: "Quota temporarily exhausted",
                  }
                : { type: "done", data: { text: "Recovered answer" } };
            c.enqueue(new TextEncoder().encode(JSON.stringify(e) + "\n"));
          },
          cancel() {
            return new Promise(() => {});
          },
        }),
        { headers: { "content-type": "application/x-ndjson" } },
      ),
  );
  a.document.getElementById("message-input").value = "Follow up";
  a.document
    .getElementById("chat-form")
    .dispatchEvent(new a.window.Event("submit", { cancelable: true }));
  await tick();
  await tick();
  assert.equal(vm.runInContext("chat.current.busy", a.context), false);
  assert.match(a.document.getElementById("error-text").textContent, /Quota/);
  assert.equal(vm.runInContext("chat.current.messages.length", a.context), 1);
  a.document.getElementById("retry-button").click();
  await tick();
  await tick();
  assert.equal(n, 2);
  assert.equal(vm.runInContext("chat.current.messages.length", a.context), 2);
  assert.match(
    a.document.getElementById("chat-history").textContent,
    /Recovered answer/,
  );
});
test("Stop works even when the transport ignores abort and never emits a frame", async () => {
  const a = await app(
    () =>
      new Response(
        new ReadableStream({
          cancel() {
            return new Promise(() => {});
          },
        }),
        { headers: { "content-type": "application/x-ndjson" } },
      ),
  );
  a.document.getElementById("message-input").value = "follow-up";
  a.document
    .getElementById("chat-form")
    .dispatchEvent(new a.window.Event("submit", { cancelable: true }));
  await tick();
  assert.equal(
    a.document.getElementById("stop-button").classList.contains("hidden"),
    false,
  );
  a.document.getElementById("stop-button").click();
  await tick();
  await tick();
  assert.equal(vm.runInContext("chat.current.busy", a.context), false);
  assert.equal(vm.runInContext("chat.current.messages.length", a.context), 1);
});
