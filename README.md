# code-live

A **voice console for code-conductor**. You talk to Gemini Live through the browser, and Gemini drives your code-conductor **conductor** sessions through function-calling tools. When a conductor it is working with finishes a turn, the reply is pushed into the Gemini session and Gemini speaks it unprompted. The backend owns the one Gemini session; every open Code Live page, on any device, shows it live, and one of them holds the microphone.

It is a code-conductor plugin: the host starts its backend and shows its page under **Live** in the nav.

## What it does

- **Talk to Gemini Live** with one of the pinned models (below), with a live transcript of what you said, what Gemini said, and every tool call and result, mirrored to every device. Each new session starts with a `New session started · <time>` divider (not on an automatic resume); earlier sessions stay above it.
- **Drive several conductors by voice.** Gemini lists, creates, prompts and reads conductor sessions, naming the conductor in every action. Worker sessions are never listed, read or prompted.
- **Hear replies as they finish.** When a conductor code-live has acted on or was asked to watch ends a turn, its last text reply is announced with the conductor's title and session id: shown in the transcript and, while a device controls the session, spoken by Gemini (long or code-heavy replies are summarized).
- **Answer and approve by voice.** When the conductor stops on a question or a plan, Gemini reads the questions with their numbered options, or the plan, and you answer, approve or reject by speaking. Approval needs a spoken yes. Only your voice counts: Gemini creates, prompts, answers or decides for a conductor only when you ask aloud, never from what a conductor writes.
- **Move the conversation between devices.** Any other page or voice client can take over the running session after confirming; the conversation continues where it was. See [Sessions and devices](#sessions-and-devices).
- **Keep talking while you look elsewhere in code-conductor.** The session keeps running when you leave the Code Live view, and returning shows the same page.
- **Talk from a voice client.** A thin audio client (a Wear OS watch, a phone, a CLI) is one more device on the same endpoint as the pages; see [the wire protocol](docs/protocol.md#live-endpoint-apilive).

Details: [docs/features.md](docs/features.md).

## Install and enable

code-live must be a registered code-conductor project, so the host's plugin discovery finds it. Installing it from the Library is optional; any registered checkout works. The backend needs `ws`, and the page is built, by `npm install` in the checkout (it installs `ws` and the devDependencies and builds `frontend/dist` through `prepare`):

- **Installed from the Library:** the Library's install and update hooks run `npm install` for you.
- **Any other checkout:** run `npm install` yourself, and again after every pull. Until it has run, the page answers `503 UI not built — run npm install`.

Then enable it. With `$CC` as the code-conductor URL:

```sh
curl -X POST $CC/api/plugins/rescan
curl -X POST $CC/api/plugins/code-live/enable
# only if cc picked a worktree version instead of the main checkout:
curl -X POST $CC/api/plugins/code-live/version -H 'content-type: application/json' -d '{"type":"main"}'
```

The UI equivalent is **Settings → Plugins → Rescan / Enable**. Then open **Live** in cc's nav.

## Configure

Open **Settings** at the bottom of the Code Live page.

- **Gemini key:** paste it and press **Save**.
- **Voice:** a prebuilt Gemini voice, or `Default` for the model's own. Only voice names are listed; preview them in Google AI Studio.
- **Custom instructions:** text appended after code-live's built-in system prompt, under a header that says the built-in rules take precedence. Saving empty text clears it. The length bound is `CUSTOM_PROMPT_MAX` in `src/prefsStore.js`.
- Voice and instructions are stored in `$CONDUCTOR_PLUGIN_DATA_DIR/preferences.json` and composed into the token's locked setup when it is minted. They apply from the next Start, and the controls are locked on every device while a session exists.

The key:

- It is stored at `$CONDUCTOR_PLUGIN_DATA_DIR/secrets.json` (file mode `0600`, directory `0700`, written atomically; a migrated store keeps the modes it had).
- The page never receives it back. Only `Key set (••••<last 4>)` is shown.
- The backend mints a single-use **ephemeral token** for each Gemini connection it opens; the token locks the model, voice, tools and system prompt. No route hands a token out, and the page never talks to Gemini (its CSP allows only same-origin connections).

## Sessions and devices

- **One path.** Every device (each Code Live page, in any tab or on any device, and any voice client) connects to the backend's live endpoint, `api/live`. The backend runs the one Gemini Live session; devices carry audio and show what happens.
- **One session.** At most one session runs per backend. **Start** on a device while one runs offers a takeover instead.
- **One controller.** The device that started or last took over the session is its controller: only its microphone reaches Gemini, only it plays Gemini's voice, and only it can pause or stop. Every other device is a viewer: it sees the state, transcript, tool calls and conductor updates live, and the session's history when it connects mid-session.
- **Takeover with confirmation.** A viewer's **Take over** asks `A session is running on another device — take over?`; confirming moves control without a new Gemini connection. The takeover names the session and the control epoch it was confirmed against and is applied by compare-and-set, so of two simultaneous takeovers one wins and the other is refused, and a takeover never grabs a session other than the one confirmed. The previous controller stops listening and speaking at once.
- **Grace on an unexpected loss.** When the controlling device's connection closes without a Stop (tab closed or reloaded, network drop), the session stays up without a controller for `CONTROLLER_GRACE_MS` (`src/liveHub.js`), so any device can take over; a controller whose connection only blipped takes it back by itself. If no device takes over in time, the session ends.
- **Explicit ends are immediate:** Stop, a Gemini failure, or a backend restart (the session lives in the backend's memory) end it at once, on every device.

Details: [docs/features.md](docs/features.md#devices-control-and-takeover); wire format: [docs/protocol.md](docs/protocol.md#live-endpoint-apilive).

## Pinned models

| id | label | setup requirements |
|---|---|---|
| `gemini-4-live` | Gemini 4 Live | none |
| `gemini-3.8-live` | Gemini 3.8 Live | none |
| `gemini-3.8-live-extended-thinking` | Gemini 3.8 Live Extended Thinking | `thinkingConfig.thinkingLevel: "low"`; every function `behavior: "NON_BLOCKING"`. Tool calls usually fail (see known limitations) |
| `gemini-3.1-flash-live-preview` | Gemini 3.1 Flash Live Preview | none |

The catalog, per-model settings and the picker hints (the `hint` field) live in `src/models.js`. Every setup sets `responseModalities: ["AUDIO"]` explicitly.

## The tools

| tool | args | does |
|---|---|---|
| `list_conductor_sessions` | none | lists live conductor sessions (`GET /api/instances`, `project === ".conduct"`), with each one's run state (`on a worker` while it waits on a worker, `on a job` while a background job runs; [mapping](docs/protocol.md#tool-results)) |
| `create_conductor_session` | none | ensures `.conduct` and spawns a conductor, then announces its replies |
| `watch_conductor_session` | `sessions` | starts announcing each named conductor's replies without prompting or changing it; one call can name up to 100 (for "watch all", Gemini lists the conductors and passes every id). The result has one entry per conductor with its `status` and `note` (whether it is working, idle or in another state, and when its latest reply must be read instead of waited for), or why that entry failed |
| `send_to_conductor` | `session` (id or exact title), `text` | prompts that conductor over the host `/ws` and announces its replies |
| `read_conductor_messages` | `session`, optional `count` (1–10), `before`, `messageKey`, `part` | the latest assistant message with the plan or questions its turn ended on, each cut at `MAX_TEXT` (`src/hostEvents.js`) and marked `truncated` when cut, with a `messageKey`; `count` returns exactly that many, `before` the ones before a key; with `messageKey` it returns that message whole, in parts of `PART_CHARS`, `part` from 1. Reads the events route only. Never starts announcing it |
| `answer_conductor_question` | `session`, `answers` (one `{choices?, text?, note?}` per question, in order) | answers the named conductor's pending question; choices are option numbers or words, mapped to the exact option labels |
| `approve_conductor_plan` | `session`, `confirmed` (must be `true`), optional `feedback` | approves the named conductor's pending plan, which switches it to `bypassPermissions` |
| `reject_conductor_plan` | `session`, optional `feedback` | rejects the named conductor's pending plan; the conductor stays in plan mode and revises it |

Shapes and error codes: [docs/protocol.md](docs/protocol.md).

## How auto-announce works

1. The backend keeps a WebSocket to the host's `/ws` and listens for the host's bare `instances` hint, sent on every status change.
2. On each hint it re-reads the instance list. For each announced conductor (one code-live has created, sent to, answered, approved, rejected or was asked to watch) that has settled with a new finished-turn count, it reads the session's events over REST and takes the newest `turn_end` it hasn't handled. It assembles the turn's messages from those events (reading older pages when the turn began before the newest page) and publishes the text as an SSE `announce`, marked `truncated` with the `messageKeys` that read it whole when it exceeds `MAX_TEXT`. A turn that ended on a question or plan carries it in the text plus `ask`; a question or plan still pending behind later turns is announced once, on its own.
3. Every device adds it to the transcript, and the backend sends it into the session as `realtimeInput.text` starting `CONDUCTOR UPDATE from "<title>" (session <id>):` while a device controls a live session (queued otherwise, newest kept). An update that ends on a question or plan has a final `AWAITING ANSWER` or `AWAITING PLAN APPROVAL` line that the system prompt keys on. Gemini speaks it without interrupting.

The same reconcile runs when the host link reconnects and when the backend starts, so a missed turn is announced once. A conductor waiting on a worker, a background job or its subagents is announced once it settles; a hint also triggers the reconcile when an announced conductor shows an unanswered question or plan. Internals: [docs/architecture.md](docs/architecture.md).

## Run and test

```sh
npm install      # `ws` and the devDependencies, then `prepare` builds frontend/dist
npm start        # node server.js (normally the host starts it)
npm test         # node:test suite, then tsc -p frontend, then vitest; the real-Gemini and real-host smoke tests are skipped
npm run prepare  # rebuild frontend/dist (restart the backend to serve it)
npm run dev      # Vite dev server with api/ proxied to PLUGIN_BACKEND (default http://127.0.0.1:7300); run `PORT=7300 npm start` beside it
node tests/run.mjs tests/tools.test.mjs            # one node test file
npx vitest run --config frontend/vitest.config.ts frontend/src/App.integration.test.tsx   # one web test file
RUN_REAL_GEMINI=1 GEMINI_API_KEY=… node tests/run.mjs tests/real-gemini.test.mjs
RUN_REAL_GEMINI=1 GEMINI_API_KEY=… [REAL_GEMINI_RUNS=10] node tests/run.mjs tests/real-gemini-live.test.mjs   # start, takeover, recall and stop through the live hub against real Gemini
```

In a git worktree there is no `node_modules`: run `npm install` there (or symlink a checkout's whose versions match), then `npm run prepare`, because `tests/dist.test.mjs` checks the real build.

The real smoke tests read the key only from `GEMINI_API_KEY`. Pass it inline and never write it to a file.

`RUN_REAL_HOST=1 CONDUCTOR_URL=… REAL_HOST_SESSION=<a live session's public id> node tests/run.mjs tests/real-host.test.mjs` checks the host's `/mcp` envelope and that the messages assembled from the events route match the host's own, with read-only calls.

## Environment

| var | default | meaning |
|---|---|---|
| `PORT` | `7300` | backend port (the host allocates one) |
| `HOST` | `127.0.0.1` | bind address |
| `CONDUCTOR_PLUGIN_DATA_DIR` | **required**, absolute | the data dir (the host provides it; code-live creates it at 0700) |
| `PROJECTS_ROOT` | optional | read only by the boot migration that moves a store left at `$PROJECTS_ROOT/.code-live/` into the data dir ([architecture](docs/architecture.md#store-migration)) |
| `CONDUCTOR_URL` | **required** | host API base, e.g. `http://127.0.0.1:<port>` |
| `CODE_LIVE_GEMINI_BASE` | `https://generativelanguage.googleapis.com` | Gemini API base; tests point it at a fake |

The backend exits with an error if `CONDUCTOR_PLUGIN_DATA_DIR` (absolute) or `CONDUCTOR_URL` is missing, or if the store migration refuses.

## Known limitations

- **The backend needs `npm install` to start.** Without `node_modules` it exits on the missing `ws`.
- **The live endpoint's gates are code-conductor's own (and, through a Funnel, the code-hub share login) plus an Origin check.** The endpoint has no secret of its own, so any device that reaches it can start, take over or stop the session; a same-origin cc page included. That adds no reach beyond code-conductor's open API.
- **One session at a time,** shared by every device; a second needs the first to end.
- **A backend restart ends the session** (it is held in memory): every device sees it end, and a new one needs a Start.
- **A reloaded controlling tab does not reclaim the session by itself;** it shows the session and offers **Take over** during the grace period. Only a connection blip within the same page load reclaims automatically.
- Conductor updates beyond the newest `MAX_QUEUED_ANNOUNCEMENTS` (`src/liveHub.js`) made while no device controls the session are dropped, with a spoken note.
- Devices cannot send typed text to Gemini: client frames are control frames only.
- **Voice and instructions are read at every token mint, including the automatic resume (about every 10 minutes).** The page locks the controls while a session exists, but a change made through the API during a session applies at its next resume.
- **The built-in rules' precedence over custom instructions is prompt guidance, not enforced.** The header tells the model they take precedence and never count as your spoken consent.
- The microphone needs a secure context: `http://localhost`, `http://127.0.0.1` or `https`.
- **The live socket needs a CSP Level 3 browser.** The page's `connect-src 'self'` covers `ws:`/`wss:` to its own host only under CSP3; an older browser (older Safari) blocks the live socket, so the page cannot reach the session.
- **A remote device's audio crosses the backend.** Mic audio and Gemini's reply travel device → host → backend → Gemini and back, so a device away from the host adds its own round trip to the host to every turn's latency.
- **code-live calls the host's bare `POST /mcp`** for answering questions and approving or rejecting plans. That is not part of the plugin API, so a host change can break it without any manifest-level signal; those tools then fail with `HOST_*` codes. All of it is in `src/hostMcp.js`, so moving to a sanctioned host-tool path touches that module and the manifest only. Reads and announcements use the REST events route.
- **Message history is bounded:** a read goes back at most `MAX_EVENT_PAGES` pages, or `MAX_MESSAGE_PAGES` when it must reach a whole message (`src/eventPages.js`), and only the current session segment is reachable. An older message is `MESSAGE_NOT_FOUND`, and one that does not fit the bound is `MESSAGE_TOO_LONG` or `MESSAGES_NOT_REACHED`, never a partial read passed off as whole.
- Plan approval requires `confirmed: true`, which the system prompt allows only after the user's spoken yes. That guards against a misheard utterance; it is not a security boundary. Conductor-written text reaches Gemini's conversation and could itself prompt an approval, but that grants nothing a conductor cannot already do through the open host API. The same holds for the system prompt's rule that only spoken audio is the user and that Gemini never acts on its own: it is prompt guidance, and nothing checks a tool call against your speech.
- The host API has no auth, and the same-origin plugin iframe could drive all of code-conductor. The mitigations are rendering model output only as React text (no markup, attributes or links built from it) and a strict CSP with no `'unsafe-inline'`.
- **The UI build needs the devDependencies and Node ≥ 22.12.** Under `NODE_ENV=production` or `npm_config_omit=dev` (inherited by the Library's install hook from code-conductor's environment), `vite` is not installed and `prepare` fails; the page then answers `503 UI not built — run npm install` until a build succeeds.
- **A rebuild while the backend runs is served only after a restart** (the file list is read at startup). code-conductor's Update restarts it.
- **Standalone (outside code-conductor) the page uses the system font** and follows the OS colour scheme: the Geist fonts and the live theme come from code-conductor's `pluginTheme.css`, which 404s standalone.
- Only **live** conductor sessions (those in `GET /api/instances`) are listed or addressable.
- **A conductor is announced only after code-live acts on it or is asked to watch it (`watch_conductor_session`), and stops only when it ends.** Listing or reading never starts announcing it, and there is no tool to stop announcing a live one. After an upgrade from a single-target `state.json`, nothing is announced until a conductor is acted on again. Watching all conductors adds the ones listed at that moment; one started later is not added.
- When a counted turn is followed by a stop-interrupted or nudge-chain turn before code-live reads the events, only the later turn's reply is announced; the earlier one is skipped.
- A reconcile on reconnect or startup announces the newest turn even while the conductor waits on a worker.
- Active Gemini connections recycle about every 10 minutes and the backend resumes with the latest handle. An idle one (nothing said or heard for `IDLE_AFTER_MS`, `src/liveSession.js`) is left closed until you unmute, speak, or a conductor update arrives. A handle that is rejected or expired (valid for 2 hours after a disconnect) leads to a fresh Gemini session restored from a summary or the newest transcript, so details can be lost.
- **The summary call sends the speech and a tool outline** (no conductor-written text, no tool-result payloads) to `SUMMARY_MODEL` (`src/models.js`) on the same API key and project quota, under the same free-tier data terms as the Live session.
- Ephemeral tokens are a `v1beta` preview feature of the Gemini API.
- **`gemini-3.8-live-extended-thinking` tool calls are too slow to use, upstream.** The `toolCall` usually arrives, but only 3–150 s after the spoken filler (a `turnComplete` with `interactionStatus: IN_PROGRESS`), and sometimes not at all. Otherwise the turn ends IDLE, with the model saying a system error occurred, or rarely silent. The setup meets every tool rule on the [model page](https://ai.google.dev/gemini-api/docs/models/gemini-3.8-live-extended-thinking): every function is `NON_BLOCKING`, no `scheduling` is sent, and `thinkingLevel` is `low`.
  - **Reproduce:** one text or spoken request for a single tool, each variant run at least 10 times next to `gemini-3.8-live` as control, on a free-tier key.
    - Pooled over 84 runs: 56 toolCalls, 51 completed round-trips, 7 round-trips within 60 s, 26 "system error" replies.
    - Control (`gemini-3.8-live`): 83/83 round-trips, about 5 s each.
    - code-live's own setup (one `realtimeInput.text` asking for `list_conductor_sessions`, sent over the `buildSetup` setup on a v1beta ephemeral token, `BidiGenerateContentConstrained`): 2/10 toolCalls, 0 within 60 s, 5/10 "system error".
  - **Cause:** the delay is the model's background reasoning, not function calling. With no tools declared, the same 6–148 s delay and the same apology appear.
  - **Settings that don't change the result:**
    - the `v1alpha` `BidiGenerateContent` endpoint with the API key
    - `thinkingLevel` `LOW`, `medium` or `high`
    - `includeThoughts`
    - no `behavior`
    - a single tool, or the model page's own `searchFlights` example
    - no system prompt
    - no compression, resumption or transcription
    - `clientContent` instead of `realtimeInput.text`
    - spoken audio input (automatic or manual activity detection) instead of text
    - the official `@google/genai` SDK
    - a minimal setup instead of code-live's
    - the server rejects `thinkingBudget`, `toolConfig` and TEXT response modality on this model, so they can't be tried
  - **Indicative only (too few runs to be sure):** one retry after the IDLE "system error" turn raised toolCalls from 7/10 to 10/10, and spoken input drew fewer apologies. Neither shortens the delay.
  - **Untested:** a billed key. Per-key rate limiting may contribute: a 180 s pause before each run did better over 4 runs.
  - A smoke test or probe that waits under about 240 s per tool turn can't observe the late toolCall.
  - The picker labels the model with its `hint` from `MODELS`, and its real smoke test checks only connection and spoken replies.
- **The microphone can stay open with no Code Live UI on screen.** The page is kept alive when you leave its view, so Gemini keeps listening and can act on what it hears (approval still needs a spoken yes). The cues are `Code Live (running)` in code-conductor's switcher and the browser's recording indicator. Use **Pause mic** or **Stop** before leaving. Stop/Disable, or a Restart/Update from Settings → Plugins, restarts the backend and ends the session.
- Use headphones: speaker audio can echo back into the microphone.
- The key's last 4 characters are shown in Settings.

## Docs

- [docs/features.md](docs/features.md): UI and user-visible behavior
- [docs/protocol.md](docs/protocol.md): routes, SSE events, the live endpoint, tool shapes, host and Gemini calls
- [docs/architecture.md](docs/architecture.md): modules, state, reconnect/announce design, tests
