# Kramer Superintelligence

A small Gemini chat app: streaming text replies, agentic web search, Study Mode, multimodal attachments, optional Firebase accounts and shared saved chats, and Live voice.

Try it at [kramerintel.vercel.app](https://kramerintel.vercel.app). No login or personal API key is required for ordinary use. The [Windows WebView2 wrapper](../../releases) continues to load the same site.

## Run locally

Requires a current Node.js release supporting `AbortSignal.timeout` (Node 22+ recommended).

```sh
npm ci
npm run dev -- --demo
```

The demo uses an explicitly labeled local response and disables cloud accounts and Live connections. It never sends demo conversations to Gemini or Firebase.

For real API calls, provide the same existing environment variables used by Vercel and run `npm run dev`:

- `GEMINI_API_KEY`: the existing server-side Gemini Developer API key.
- `TAVILY_API_KEY`: optional. Enables the model-controlled `web_search` tool using Tavily; without it, chat still works and discloses that search is unavailable.
- `FIREBASE_API_KEY`: the existing Firebase web configuration key.

The server deliberately does not load or print secret files. Node's `--env-file` option can load a local ignored `.env` file, e.g. `node --env-file=.env scripts/dev-server.js`.

## Deployment and compatibility

Keep the existing Vercel project, domain, static `public/` directory, and functions in `api/`. No new environment variables, Firebase console settings, billing enablement, indexes, Storage buckets, authentication providers, or database migrations are required by this change. The existing pinned Firebase SDK is retained to reduce compatibility risk.

The Firebase contracts remain:

- `users/{uid}`: `email`
- `chats/{chatId}`: `title`, `ownerId`, `collaborators`, `createdAt`
- `chats/{chatId}/messages/{messageId}`: `role`, `parts`, `id`, optional `userId`, `createdAt`

Existing message IDs, inline attachment Data URLs, `fileInfoForDisplay`, and `searchSuggestionHtml` still load. New writes use stable message IDs for retryable saves. Existing `/api/config` and `/api/chat` JSON contracts remain supported. Legacy clients receive JSON. The web app uses opt-in newline-delimited streaming events, including search progress, final text/source metadata, and a Stop control. Only the completed answer is persisted; stopping or a failed stream preserves the prior conversation.

`vercel.json` gives text generation a 120-second function budget and token provisioning 30 seconds. Preview before merging to production. Production security rules are not in this repository; compatibility with the deployed rules must be checked using the existing accounts, without changing those rules.

## Gemini models and free tier

Chat uses the open-source Vercel AI SDK (`ai` and `@ai-sdk/google`) directly against the Gemini Developer API with the existing API key, not AI Gateway. The SDK handles tool-call/result history, reasoning signatures, parallel tool calls and the agent loop. KSI owns model failover, validation, the legacy chat format and the UI.

Model eligibility verified against [Google pricing](https://ai.google.dev/gemini-api/docs/pricing) on December 31, 2026:

| Mode             | Models in fallback order                                                          |
| ---------------- | --------------------------------------------------------------------------------- |
| Chat and Search  | `gemini-helium`, `gemini-4-hydrogen`, `gemini-3.8-flash`, `gemini-3.5-flash-lite` |
| Office documents | Helium, Hydrogen (compatible subset)                                              |
| Live voice       | `gemini-live-1`                                                                   |

Both chat modes share the same model routing; Search enables the custom `web_search` tool only if the Tavily key is present. The model decides whether, when and what to search. The tool POSTs to Tavily with basic depth and at most five results. Five model steps per attempt, deduplicated queries, an eight-second search timeout and a 110-second request deadline bound latency. The model can make any useful searches; it avoids gratuitous or duplicate calls, without a fixed query cap; an upstream search failure disables further searches for that turn. All chat turns use medium thinking. The AI SDK uses Google's current Interactions API with stateless requests, the original 22-second transport timeout per Google request and the current 110-second overall deadline. Browser progress remains streamed, but the Google call uses regular JSON. Models are tried in priority order and fail over on eligible provider statuses or the original transport timeout. When Google explicitly supplies Retry-After or RetryInfo on an eligible error, the free Vercel Runtime Cache retains actual availability state across warm and cold workers (regional, best-effort). After the provider's retry window expires, a previously failed higher-priority model is tested by one background recovery probe when a historically successful lower model can answer immediately. Successful probes restore priority; unsuccessful probes retain actual failure evidence. Recovery uses a short, synthetic health prompt with no user data or web tools, not a second user generation. No arbitrary model deadline, no invented retry period, no synchronous wait for a recovery probe. The first uncached failure can still incur the original timeout. No skip, adaptive short deadlines or Google server deadlines. The last model step disables tool choice to allow a final answer. Sources are derived from retrieved results, not fabricated model metadata. If search fails, the answer explicitly discloses it.

Model fallback occurs for HTTP 404, 429 and 5xx, including equivalent structured errors inside an already-open Google SSE response. Provider retries are disabled; the next model is attempted immediately. Terminal events settle the client without requiring socket EOF. Google Search grounding is never attached. The application uses free-tier models only and does not enable or modify billing. All visitors share the existing project's free quotas. Maintain both Gemini and Tavily on free plans; code cannot enforce a separate account's billing settings.

## Live voice

`POST /api/live-token` creates a single-use token constrained to the chosen audio model, system instruction, and transcription settings. The token must start a session within a minute and expires after eight minutes. The permanent API key stays on the server. The browser connects directly to Gemini's constrained WebSocket endpoint, with AudioWorklet microphone capture, 16 kHz PCM input, PCM playback, interruption handling, mute, and an End call button.

Completed text transcripts join the current conversation; raw recordings are not stored in Firebase. Voice is optional and needs HTTPS/localhost, microphone permission, and a supported browser. Calls end cleanly on navigation, chat changes, token expiry, or connection failure. Start another call to continue; automatic reconnection is intentionally omitted to avoid duplicate turns and hidden quota use. Saved-chat transcripts use the existing schema.

The token route checks browser origins and issues short-lived constrained credentials. Guest access remains available; origin checks are not authentication or a distributed abuse limiter. Google project quotas remain the final shared usage limit.

References: [ephemeral tokens](https://ai.google.dev/gemini-api/docs/live-api/ephemeral-tokens), [WebSocket protocol](https://ai.google.dev/gemini-api/docs/live-api/get-started-websocket), [REST reference](https://ai.google.dev/api/live).

## Files and privacy

The entire encoded API request is limited to 4 MB, below Vercel's 4.5 MB limit. Large browser-decodable images are resized, and direct files must fit the request. Saving additionally checks each legacy message against a conservative 900 KB budget below Firestore's 1 MiB document limit. Images, PDFs, small audio/video files and Word/Excel/PowerPoint files are supported within this limit. Older turns are omitted from outgoing requests when necessary; stored chats are unchanged. Some files can be used locally but are too large to cloud-save; the UI reports this before creating a partial save. File bodies and credentials are never intentionally logged.

Unsaved chats remain in tab memory and disappear on refresh or closing the tab. Signing in preserves the current unsaved chat. See [privacy.md](privacy.md) for service/data details.

## Checks and maintenance

```sh
npm run check
npm test
npm audit
```

Local tests check deterministic validation, UI state, legacy data and storage semantics. They are not evidence that upstream Gemini and Tavily services are available. Run `npm run test:live` after production deployment for real first-turn/follow-up and Tavily calls, including actual model routes, fallback events, and response timing. It uses the public deployment without credentials or fabricated upstream errors and is intentionally not run on every push, to preserve the shared free quotas.

Browser libraries are vendored with licenses and pinned in `package-lock.json`. After explicitly updating them, run `npm run vendor` and commit the refreshed vendor assets. There is no production bundler or framework migration.

Before production rollout, verify existing sign-in/reset, cloud-save-and-continue, old attachments, two-account sharing, editing/regeneration, repeat deletion, actual free-key Search/text requests, and a microphone call in the intended browsers/Windows wrapper. Mock tests cannot certify deployed Firebase rules or account-specific Gemini availability.
