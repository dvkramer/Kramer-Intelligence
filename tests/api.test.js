// Deterministic validation only. Live Google and Tavily behavior is verified
// by npm run test:live, not by fabricated provider responses.
import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import chat from "../api/chat.js";
import live from "../api/live-token.js";
import {
  prepareHistory,
  readBody,
  systemPrompt,
  CHAT_MODELS,
  LIVE_MODEL,
} from "../lib/gemini.js";

const oldKey = process.env.GEMINI_API_KEY;
afterEach(() => {
  if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
  else process.env.GEMINI_API_KEY = oldKey;
});
function response() {
  return {
    headers: {},
    statusCode: 200,
    setHeader(k, v) {
      this.headers[k] = v;
    },
    status(s) {
      this.statusCode = s;
      return this;
    },
    json(d) {
      this.body = d;
      return this;
    },
    end() {},
  };
}
test("model routing configuration retains the requested free models and Live 1", () => {
  assert.deepEqual(CHAT_MODELS, [
    "gemini-helium",
    "gemini-4-hydrogen",
    "gemini-3.8-flash",
    "gemini-3.6-flash",
    "gemini-3.5-flash-lite",
    "gemini-3.1-flash-lite",
    "gemma-4-26b-a4b-it",
  ]);
  assert.equal(LIVE_MODEL, "gemini-live-1");
});
test("system instruction retains KSI identity, study guidance and timezone handling", () => {
  const p = systemPrompt({
    isStudyModeActive: true,
    timezone: "not/a/timezone",
  });
  assert.match(
    p,
    /You are Kramer Superintelligence \(KSI\), an AI assistant developed by Daniel Vincent Kramer/,
  );
  assert.match(p, /Study Mode/);
});
test("legacy attachment data and display-only parts are converted without schema migration", () => {
  const actual = prepareHistory([
    {
      role: "user",
      parts: [
        {
          inlineData: {
            mimeType: "image/png",
            data: "data:image/png;base64,YWJj",
          },
        },
        { fileInfoForDisplay: { type: "image", dataUrl: "legacy" } },
        { searchSuggestionHtml: "legacy" },
      ],
    },
  ]);
  assert.deepEqual(actual, [
    {
      role: "user",
      parts: [{ inlineData: { mimeType: "image/png", data: "YWJj" } }],
    },
  ]);
});
test("malformed history, unsafe MIME and invalid attachment encoding are rejected", () => {
  for (const h of [
    null,
    [],
    [{ role: "system", parts: [{ text: "bad" }] }],
    [{ role: "user", parts: [null] }],
    [
      {
        role: "user",
        parts: [{ inlineData: { mimeType: "image/svg+xml", data: "YWJj" } }],
      },
    ],
    [
      {
        role: "user",
        parts: [{ inlineData: { mimeType: "image/png", data: "bad!" } }],
      },
    ],
  ]) {
    assert.throws(() => prepareHistory(h));
  }
});
test("body validation rejects oversized requests before any provider invocation", () => {
  assert.throws(() =>
    readBody({
      body: {
        history: [{ role: "user", parts: [{ text: "x".repeat(4_000_001) }] }],
      },
    }),
  );
});
test("chat route rejects invalid request and unconfigured provider before generation", async () => {
  delete process.env.GEMINI_API_KEY;
  const missing = response();
  await chat({ method: "POST", headers: {}, body: {} }, missing);
  assert.equal(missing.statusCode, 503);
  process.env.GEMINI_API_KEY = "validation-only-not-a-key";
  const invalid = response();
  await chat({ method: "POST", headers: {}, body: { history: [] } }, invalid);
  assert.equal(invalid.statusCode, 400);
});
test("Live rejects cross-origin or non-JSON requests before token creation", async () => {
  const req = {
    method: "POST",
    headers: {
      host: "example.test",
      origin: "https://other.test",
      "content-type": "application/json",
    },
    body: {},
  };
  const blocked = response();
  await live(req, blocked);
  assert.equal(blocked.statusCode, 403);
  req.headers.origin = "https://example.test";
  req.headers["content-type"] = "text/plain";
  const invalid = response();
  await live(req, invalid);
  assert.equal(invalid.statusCode, 415);
});
