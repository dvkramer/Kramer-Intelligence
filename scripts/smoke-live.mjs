// Live production smoke test. No mocked Google/Tavily responses, no deliberately
// exhausted quotas, and no secret keys in this runner. Run only after deployment
// (not on every push, which would waste the shared free quotas).
import test from "node:test";
import assert from "node:assert/strict";
import { CHAT_MODELS } from "../lib/gemini.js";

const base = (
  process.env.KSI_LIVE_URL || "https://kramerintel.vercel.app"
).replace(/\/$/, "");
const user = (text) => ({ role: "user", parts: [{ text }] });
const model = (text) => ({ role: "model", parts: [{ text }] });
async function turn(history) {
  const started = performance.now();
  const response = await fetch(base + "/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ history, searchEnabled: true, stream: true }),
    signal: AbortSignal.timeout(125000),
  });
  assert.equal(response.status, 200);
  assert.match(
    response.headers.get("content-type") || "",
    /application\/x-ndjson/,
  );
  const reader = response.body.getReader(),
    decoder = new TextDecoder();
  let buffer = "",
    done,
    firstText,
    searches = 0,
    searchResults = 0,
    fallbacks = [],
    upstream = [];
  try {
    while (!done) {
      const { value, done: eof } = await reader.read();
      buffer += decoder.decode(value, { stream: !eof });
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) {
        if (!line) continue;
        const e = JSON.parse(line);
        if (e.type === "provider-response")
          upstream.push({ model: e.model, status: e.status, headersMs: e.elapsedMs });
        if (e.type === "fallback") {
          const last = upstream.at(-1);
          if (e.reason === "transport-timeout") {
            assert.equal(e.status, null);
          } else {
            assert.ok(e.status === 404 || e.status === 429 || (e.status >= 500 && e.status <= 599));
            assert.equal(last?.model, e.model);
            assert.equal(last.status, e.reason === "interaction" ? 200 : e.status);
          }
          fallbacks.push(e.reason === "transport-timeout" ? e.reason : e.status);
        }
        if (e.type === "search") searches++;
        if (e.type === "search-result" && e.status === "ok")
          searchResults += e.count;
        if (e.type === "delta" && firstText === undefined)
          firstText = Math.round(performance.now() - started);
        if (e.type === "error")
          assert.fail(`Live provider returned ${e.status}: ${e.error}`);
        if (e.type === "done") {
          done = e.data;
          break;
        }
      }
      if (eof) break;
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  assert.ok(done?.text?.trim(), "No completed live model answer");
  assert.ok(
    CHAT_MODELS.includes(done.modelUsed),
    `Unexpected model ${done.modelUsed}`,
  );
  assert.ok(Array.isArray(done.sources));
  assert.equal(done.searchSuggestionHtml, null);
  console.log(
    JSON.stringify({
      model: done.modelUsed,
      firstTextMs: firstText,
      elapsedMs: Math.round(performance.now() - started),
      searches,
      searchResults,
      fallbacks,
      upstream,
    }),
  );
  return { data: done, searches, searchResults };
}
test(
  "live production: first turn and real follow-up complete",
  { timeout: 260000 },
  async () => {
    const first = await turn([user("Hi")]);
    assert.equal(first.searches, 0, "Greeting spent a Tavily request");
    const second = await turn([
      user("Hi"),
      model(first.data.text),
      user("Who this"),
    ]);
    assert.match(second.data.text, /Kramer Superintelligence|\bKSI\b/i);
    assert.equal(
      second.searches,
      0,
      "Identity question spent a Tavily request",
    );
  },
);
test(
  "live production: explicit search executes Tavily and returns real source URLs",
  { timeout: 130000 },
  async () => {
    const r = await turn([
      user(
        "Use web search to find the official Python programming language homepage. Cite a result URL.",
      ),
    ]);
    assert.ok(r.searches > 0, "The actual model did not search");
    assert.ok(r.searchResults > 0, "The actual search returned no results");
    assert.ok(r.data.sources.length > 0, "No source URLs returned");
    for (const s of r.data.sources) assert.match(s.url, /^https?:\/\//);
  },
);
