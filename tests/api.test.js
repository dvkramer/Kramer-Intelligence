import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import chat from "../api/chat.js";
import live from "../api/live-token.js";
import {
  prepareHistory,
  systemPrompt,
  CHAT_MODELS,
  LIVE_MODEL,
} from "../lib/gemini.js";
const originalFetch = globalThis.fetch,
  oldKey = process.env.GEMINI_API_KEY,
  oldTavily = process.env.TAVILY_API_KEY;
afterEach(() => {
  globalThis.fetch = originalFetch;
  if (oldTavily === undefined) delete process.env.TAVILY_API_KEY;
  else process.env.TAVILY_API_KEY = oldTavily;
  if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
  else process.env.GEMINI_API_KEY = oldKey;
});
const history = [{ role: "user", parts: [{ text: "Hello" }] }];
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
function req(body = { history }) {
  process.env.GEMINI_API_KEY = "test-key";
  return {
    method: "POST",
    body,
    headers: {
      host: "example.test",
      origin: "https://example.test",
      "content-type": "application/json",
    },
  };
}
const answer = (parts) =>
  new Response(
    JSON.stringify({
      candidates: [{ content: { parts }, finishReason: "STOP" }],
    }),
    { status: 200 },
  );
test("legacy requests are JSON, modern, and explicitly note missing search", async () => {
  delete process.env.TAVILY_API_KEY;
  let sent;
  globalThis.fetch = async (url, options) => {
    sent = { url: String(url), options, body: JSON.parse(options.body) };
    return answer([
      { text: "First " },
      { text: "private", thought: true },
      { text: "second." },
    ]);
  };
  const res = response();
  await chat(req(), res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.match(res.body.text, /^First second\./);
  assert.match(res.body.text, /search was unavailable/i);
  assert.equal(res.body.modelUsed, CHAT_MODELS[0]);
  assert.match(sent.url, /:generateContent$/);
  assert.ok(!JSON.stringify(sent.body).includes("google_search"));
  assert.ok(sent.body.systemInstruction);
  assert.equal(sent.body.contents[0].parts[0].text, "Hello");
  assert.equal(
    new Headers(sent.options.headers).get("x-goog-api-key"),
    "test-key",
  );
  assert.ok(!sent.url.includes("test-key"));
});
test("ordinary chat uses modern models without any search tool", async () => {
  process.env.TAVILY_API_KEY = "test-tavily";
  globalThis.fetch = async (url, options) => {
    assert.ok(String(url).includes(CHAT_MODELS[0]));
    assert.ok(
      !JSON.stringify(JSON.parse(options.body).tools || []).includes(
        "web_search",
      ),
    );
    return answer([{ text: "OK" }]);
  };
  const res = response();
  await chat(req({ history, searchEnabled: false }), res);
  assert.equal(res.body.text, "OK");
});
const call = (q, signature = "c2ln") => ({
  functionCall: { name: "web_search", args: { query: q } },
  thoughtSignature: signature,
});
const tavilyResult = (q) =>
  new Response(
    JSON.stringify({
      results: [
        {
          title: "Example " + q,
          content: "Snippet " + q,
          url: "https://example.com/" + q,
        },
      ],
    }),
  );
test("model chooses parallel Tavily tool calls, receives results and cites them", async () => {
  process.env.TAVILY_API_KEY = "tavily-test";
  const calls = [];
  let modelCalls = 0;
  globalThis.fetch = async (url, options) => {
    url = String(url);
    const body = JSON.parse(options.body);
    calls.push({ url, body });
    if (url === "https://api.tavily.com/search") {
      assert.equal(
        new Headers(options.headers).get("Authorization"),
        "Bearer tavily-test",
      );
      assert.equal(body.search_depth, "basic");
      assert.equal(body.max_results, 5);
      return tavilyResult(body.query);
    }
    assert.ok(url.includes(CHAT_MODELS[0]));
    assert.ok(!JSON.stringify(body).includes("google_search"));
    assert.ok(
      body.tools.some((t) =>
        t.functionDeclarations?.some((f) => f.name === "web_search"),
      ),
    );
    modelCalls++;
    if (modelCalls === 1) return answer([call("first"), call("second")]);
    if (modelCalls === 2) {
      assert.match(JSON.stringify(body.contents), /Snippet first/);
      assert.match(JSON.stringify(body.contents), /Snippet second/);
      assert.match(JSON.stringify(body.contents), /thoughtSignature/);
      return answer([
        {
          text: "Answer [source](https://example.com/second) and https://example.com/first",
        },
      ]);
    }
    throw new Error("Unexpected third model call");
  };
  const res = response();
  await chat(req(), res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(modelCalls, 2);
  assert.equal(
    calls[0].url.includes("generativelanguage.googleapis.com"),
    true,
  );
  assert.equal(calls.filter((c) => c.url.includes("api.tavily.com")).length, 2);
  assert.deepEqual(
    new Set(res.body.sources.map((s) => s.url)),
    new Set(["https://example.com/first", "https://example.com/second"]),
  );
  assert.equal(res.body.modelUsed, CHAT_MODELS[0]);
});
test("tool failure does not fall back to Google grounding and is disclosed", async () => {
  process.env.TAVILY_API_KEY = "tavily-test";
  let modelCalls = 0;
  globalThis.fetch = async (url, options) => {
    if (String(url).includes("api.tavily.com"))
      return new Response("{}", { status: 503 });
    const b = JSON.parse(options.body);
    assert.ok(!JSON.stringify(b).includes("google_search"));
    if (++modelCalls === 1) return answer([call("news")]);
    assert.match(JSON.stringify(b.contents), /unavailable/);
    assert.equal(b.toolConfig.functionCallingConfig.mode, "NONE");
    return answer([{ text: "A best effort answer" }]);
  };
  const res = response();
  await chat(req(), res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.match(res.body.text, /search was unavailable/i);
  assert.deepEqual(res.body.sources, []);
});
test("one parallel batch cannot exceed two Tavily requests", async () => {
  process.env.TAVILY_API_KEY = "tavily-test";
  let searches = 0,
    models = 0;
  globalThis.fetch = async (url, options) => {
    const b = JSON.parse(options.body);
    if (String(url).includes("api.tavily.com")) {
      searches++;
      return tavilyResult(b.query);
    }
    if (++models === 1)
      return answer(Array.from({ length: 9 }, (_, i) => call("q" + i)));
    return answer([{ text: "Limited answer" }]);
  };
  const res = response();
  await chat(req(), res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(searches, 2);
  assert.equal(models, 2);
  assert.match(res.body.text, /search limit/i);
});
test("attachment-only opening message still receives system instructions", async () => {
  const attachment = [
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
      ],
    },
  ];
  globalThis.fetch = async (_, options) => {
    const b = JSON.parse(options.body);
    assert.ok(b.systemInstruction.parts[0].text.includes("Kramer"));
    assert.equal(b.contents[0].parts.length, 1);
    assert.equal(b.contents[0].parts[0].inlineData.data, "YWJj");
    return answer([{ text: "An image" }]);
  };
  const res = response();
  await chat(req({ history: attachment }), res);
  assert.equal(res.statusCode, 200);
});
test("malformed input fails before any Gemini call and timezone falls back", async () => {
  globalThis.fetch = () => {
    throw new Error("must not call");
  };
  for (const bad of [
    null,
    {},
    { history: [] },
    { history: [{ role: "system", parts: [{ text: "x" }] }] },
    { history: [{ role: "user", parts: [null] }] },
  ]) {
    const res = response();
    await chat(req(bad), res);
    assert.equal(res.statusCode, 400);
  }
  assert.ok(
    systemPrompt({ timezone: "not/a/timezone" }).includes(
      "Kramer Superintelligence",
    ),
  );
});
test("only transient/model availability failures fall back", async () => {
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response(
      JSON.stringify({ error: { message: "upstream secret" } }),
      { status: 403 },
    );
  };
  const res = response();
  await chat(req(), res);
  assert.equal(calls, 1);
  assert.equal(res.statusCode, 403);
  assert.ok(!res.body.error.includes("upstream secret"));
  calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return calls === 1
      ? new Response("{}", { status: 404 })
      : answer([{ text: "fallback" }]);
  };
  const fallback = response();
  await chat(req(), fallback);
  assert.equal(calls, 2);
  assert.match(fallback.body.text, /^fallback/);
});
test("429 is preserved, bounded, and provides retry guidance", async () => {
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response("{}", { status: 429 });
  };
  const res = response();
  await chat(req(), res);
  assert.equal(calls, CHAT_MODELS.length);
  assert.equal(res.statusCode, 429);
  assert.equal(res.headers["Retry-After"], "60");
});
test("invalid base64/MIME and oversized request are rejected", async () => {
  assert.throws(() =>
    prepareHistory([
      {
        role: "user",
        parts: [{ inlineData: { mimeType: "image/svg+xml", data: "YWJj" } }],
      },
    ]),
  );
  assert.throws(() =>
    prepareHistory([
      {
        role: "user",
        parts: [{ inlineData: { mimeType: "image/png", data: "bad!" } }],
      },
    ]),
  );
  const res = response();
  await chat(
    req({
      history: [{ role: "user", parts: [{ text: "x".repeat(4_000_001) }] }],
    }),
    res,
  );
  assert.equal(res.statusCode, 413);
});
test("safety and truncated responses are distinguished", async () => {
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ promptFeedback: { blockReason: "SAFETY" } }));
  const blocked = response();
  await chat(req(), blocked);
  assert.equal(blocked.statusCode, 400);
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        candidates: [
          {
            finishReason: "MAX_TOKENS",
            content: { parts: [{ text: "Partial answer" }] },
          },
        ],
      }),
    );
  const partial = response();
  await chat(req(), partial);
  assert.equal(partial.body.truncated, true);
  assert.match(partial.body.text, /^Partial answer/);
});
test("Live issues a constrained, expiring single-use token, never the server key", async () => {
  let request;
  globalThis.fetch = async (url, options) => {
    request = { url, body: JSON.parse(options.body) };
    return new Response(JSON.stringify({ name: "auth_tokens/temporary" }));
  };
  const res = response();
  await live(req({ isStudyModeActive: true }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.model, LIVE_MODEL);
  assert.equal(
    request.body.bidiGenerateContentSetup.model,
    "models/gemini-live-1",
  );
  assert.ok(request.url.endsWith("/v1beta/auth_tokens"));
  assert.equal(request.body.uses, 1);
  assert.deepEqual(
    request.body.bidiGenerateContentSetup.generationConfig.responseModalities,
    ["AUDIO"],
  );
  assert.ok(
    request.body.bidiGenerateContentSetup.systemInstruction.parts[0].text.includes(
      "Study Mode",
    ),
  );
  assert.ok(Date.parse(request.body.expireTime) - Date.now() <= 8 * 60_000);
  assert.equal(res.body.token, "auth_tokens/temporary");
  assert.ok(!JSON.stringify(res.body).includes("test-key"));
  assert.equal(res.headers["Cache-Control"], "no-store");
});
test("Live rejects cross-origin and non-JSON requests before token creation", async () => {
  globalThis.fetch = () => {
    throw new Error("must not call");
  };
  const request = req({});
  request.headers.origin = "https://other.test";
  const res = response();
  await live(request, res);
  assert.equal(res.statusCode, 403);
  request.headers.origin = "https://example.test";
  request.headers["content-type"] = "text/plain";
  const plain = response();
  await live(request, plain);
  assert.equal(plain.statusCode, 415);
});

function sse(parts, reason = "STOP") {
  const payload = {
    candidates: [{ content: { role: "model", parts }, finishReason: reason }],
  };
  return new Response("data: " + JSON.stringify(payload) + "\n\n", {
    headers: { "content-type": "text/event-stream" },
  });
}
function streamingResponse() {
  const res = response();
  res.events = [];
  res.write = (data) => res.events.push(JSON.parse(data));
  return res;
}
test("streaming uses the actual Google provider stream, tool loop, and authoritative final event", async () => {
  process.env.TAVILY_API_KEY = "tavily-test";
  let n = 0;
  globalThis.fetch = async (url, options) => {
    if (String(url).includes("api.tavily.com")) return tavilyResult("test");
    assert.match(String(url), /:streamGenerateContent/);
    const b = JSON.parse(options.body);
    assert.ok(!JSON.stringify(b).includes("google_search"));
    if (++n === 1) return sse([call("test")]);
    assert.match(JSON.stringify(b), /Snippet test/);
    return sse([{ text: "Answered https://example.com/test" }]);
  };
  const res = streamingResponse();
  await chat(req({ history, stream: true }), res);
  assert.equal(n, 2);
  assert.ok(res.events.some((e) => e.type === "search"));
  assert.ok(res.events.some((e) => e.type === "delta"));
  assert.equal(res.events.at(-1).type, "done", JSON.stringify(res.events));
  assert.equal(
    res.events.at(-1).data.text,
    "Answered https://example.com/test",
  );
  assert.deepEqual(res.events.at(-1).data.sources, [
    { title: "Example test", url: "https://example.com/test" },
  ]);
});
test("the model chain is exact and advances on every 5xx, never 400 or 403", async () => {
  const seen = [];
  globalThis.fetch = async (url) => {
    seen.push(String(url));
    return seen.length < 4
      ? new Response("{}", { status: 507 })
      : answer([{ text: "ok" }]);
  };
  const res = response();
  await chat(req({ history, searchEnabled: false }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.modelUsed, "gemini-3.5-flash-lite");
  assert.deepEqual(
    seen.map((u) => u.split("/models/")[1].split(":")[0]),
    CHAT_MODELS,
  );
});
test("Office, PDF, audio and video go through the SDK as validated inline data", async () => {
  for (const mimeType of [
    "application/pdf",
    "audio/mpeg",
    "video/mp4",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ]) {
    globalThis.fetch = async (_, opts) => {
      const b = JSON.parse(opts.body);
      assert.deepEqual(b.contents[0].parts[0].inlineData, {
        mimeType,
        data: "YWJj",
      });
      return answer([{ text: "parsed" }]);
    };
    const res = response();
    await chat(
      req({
        searchEnabled: false,
        history: [
          { role: "user", parts: [{ inlineData: { mimeType, data: "YWJj" } }] },
        ],
      }),
      res,
    );
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  }
});

test("repeated identical searches are cached and loop is bounded to three model steps", async () => {
  process.env.TAVILY_API_KEY = "tavily-test";
  let searchCalls = 0,
    modelCalls = 0;
  globalThis.fetch = async (url, options) => {
    if (String(url).includes("api.tavily.com")) {
      searchCalls++;
      return tavilyResult("repeat");
    }
    const body = JSON.parse(options.body);
    if (++modelCalls < 3) return answer([call("repeat")]);
    assert.equal(body.toolConfig.functionCallingConfig.mode, "NONE");
    return answer([{ text: "Final answer https://example.com/repeat" }]);
  };
  const res = response();
  await chat(req(), res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(modelCalls, 3);
  assert.equal(searchCalls, 1);
});
test("streaming fallback resets and attempts only the next model on quota failure", async () => {
  let models = 0;
  globalThis.fetch = async (url) => {
    const model = CHAT_MODELS[models++];
    assert.ok(String(url).includes(model));
    return models === 1
      ? new Response("{}", { status: 429 })
      : sse([{ text: "fallback answer" }]);
  };
  const res = streamingResponse();
  await chat(req({ history, stream: true, searchEnabled: false }), res);
  assert.equal(models, 2);
  assert.ok(res.events.some((e) => e.type === "reset"));
  assert.equal(res.events.at(-1).type, "done", JSON.stringify(res.events));
  assert.equal(res.events.at(-1).data.modelUsed, CHAT_MODELS[1]);
});
test("long history retains the latest user turn when token count exceeds context", async () => {
  const history = [
    { role: "user", parts: [{ text: "x".repeat(240000) }] },
    { role: "model", parts: [{ text: "old" }] },
    { role: "user", parts: [{ text: "Latest" }] },
  ];
  globalThis.fetch = async (url, options) => {
    if (String(url).endsWith(":countTokens"))
      return new Response(JSON.stringify({ totalTokens: 1_500_000 }));
    const body = JSON.parse(options.body);
    assert.equal(body.contents.length, 1);
    assert.equal(body.contents[0].parts[0].text, "Latest");
    return answer([{ text: "Retained latest" }]);
  };
  const res = response();
  await chat(req({ history, searchEnabled: false }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.contextTrimmed, true);
});

test("the model may answer without spending a search credit even with Search enabled", async () => {
  process.env.TAVILY_API_KEY = "tavily-test";
  let calls = 0;
  globalThis.fetch = async (url, opts) => {
    assert.ok(String(url).includes("generativelanguage.googleapis.com"));
    calls++;
    const body = JSON.parse(opts.body);
    assert.match(
      body.systemInstruction.parts[0].text,
      /One well-targeted query is preferred/,
    );
    assert.match(body.systemInstruction.parts[0].text, /Daniel Vincent Kramer/);
    assert.equal(body.generationConfig.thinkingConfig.thinkingLevel, "medium");
    return answer([{ text: "2 + 2 is 4." }]);
  };
  const res = response();
  await chat(req(), res);
  assert.equal(calls, 1);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.sources, []);
});
test("a second distinct query remains possible after the first result", async () => {
  process.env.TAVILY_API_KEY = "tavily-test";
  let n = 0,
    queries = [];
  globalThis.fetch = async (url, opts) => {
    const b = JSON.parse(opts.body);
    if (String(url).includes("api.tavily.com")) {
      queries.push(b.query);
      return tavilyResult(b.query);
    }
    n++;
    if (n === 1) return answer([call("first")]);
    if (n === 2) {
      assert.match(JSON.stringify(b.contents), /Snippet first/);
      return answer([call("second")]);
    }
    assert.match(JSON.stringify(b.contents), /Snippet second/);
    assert.equal(b.toolConfig.functionCallingConfig.mode, "NONE");
    return answer([
      { text: "https://example.com/first and https://example.com/second" },
    ]);
  };
  const res = response();
  await chat(req(), res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual(queries, ["first", "second"]);
  assert.equal(res.body.sources.length, 2);
});
