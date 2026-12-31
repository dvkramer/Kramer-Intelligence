import {
  CHAT_MODELS,
  MAX_CONTEXT_TOKENS,
  RequestError,
  readBody,
  prepareHistory,
  systemPrompt,
  googleRequest,
  publicApiError,
  endpoint,
} from "../lib/gemini.js";
import { runAgent } from "../lib/agent.js";

export default async function handler(req, res) {
  if (!endpoint(req, res)) return;
  if (!process.env.GEMINI_API_KEY)
    return res
      .status(503)
      .json({
        error:
          "Chat is temporarily unavailable: the server API key is not configured.",
      });
  const disconnected = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) disconnected.abort();
  };
  res.on?.("close", onClose);
  const signal = AbortSignal.any([
    AbortSignal.timeout(110_000),
    disconnected.signal,
  ]);
  let streaming = false;
  const emit = (event) => {
    if (streaming && !disconnected.signal.aborted && !res.writableEnded)
      res.write(JSON.stringify(event) + "\n");
  };
  let heartbeat;
  try {
    const body = readBody(req);
    let contents = prepareHistory(body.history);
    if (contents.at(-1).role !== "user")
      throw new RequestError("The conversation must end with a user message.");
    let contextTrimmed = body.contextTrimmed === true;
    // Preserve the latest message and trim only complete preceding turns.
    if (JSON.stringify(contents).length > 240_000) {
      try {
        const count = await googleRequest(
          `models/${CHAT_MODELS[0]}:countTokens`,
          { contents },
          { signal, timeout: 6000 },
        );
        if (count.response.ok && count.data.totalTokens > MAX_CONTEXT_TOKENS) {
          const target =
            ((JSON.stringify(contents).length * MAX_CONTEXT_TOKENS) /
              count.data.totalTokens) *
            0.85;
          while (
            contents.length > 1 &&
            JSON.stringify(contents).length > target
          ) {
            contents.shift();
            while (contents.length > 1 && contents[0].role !== "user")
              contents.shift();
            contextTrimmed = true;
          }
          if (JSON.stringify(contents).length > target)
            throw new RequestError(
              "The latest message is too large for Gemini. Please shorten it or use a smaller attachment.",
            );
        }
      } catch (error) {
        if (error instanceof RequestError) throw error;
      }
    }
    // Old clients keep the JSON contract. New clients opt into newline-delimited
    // events; only the final event is authoritative and persisted.
    streaming = body.stream === true && typeof res.write === "function";
    if (streaming) {
      res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
      res.setHeader("X-Accel-Buffering", "no");
      res.status(200);
      emit({ type: "start" });
      heartbeat = setInterval(() => emit({ type: "ping" }), 8000);
    }
    const answer = await runAgent({
      contents,
      instruction: systemPrompt(body, req.headers),
      searchEnabled: body.searchEnabled !== false,
      signal,
      emit,
      streaming,
    });
    const result = { ...answer, contextTrimmed };
    if (streaming) {
      emit({ type: "done", data: result });
      return res.end();
    }
    return res.status(200).json(result);
  } catch (error) {
    if (disconnected.signal.aborted) return;
    const status =
      error instanceof RequestError ? error.status : signal.aborted ? 504 : 503;
    const message =
      error instanceof RequestError ? error.message : publicApiError(status);
    if (streaming) {
      emit({ type: "error", status, error: message, ...(error.retryAfter ? { retryAfter: error.retryAfter } : {}) });
      return res.end();
    }
    if (error.retryAfter) res.setHeader("Retry-After", String(error.retryAfter));
    else if (status === 429) res.setHeader("Retry-After", "60");
    return res.status(status).json({ error: message });
  } finally {
    clearInterval(heartbeat);
    res.off?.("close", onClose);
  }
}
