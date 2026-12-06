# Protocol

Interface contracts of the code-live backend, and the code-conductor and Gemini APIs it uses. The host's plugin proxy maps `/plugins/code-live/<x>` to the backend's `/<x>`, WebSocket upgrades included. The page uses only relative URLs, so the paths below are what the backend sees.

## Common rules

- **Headers on every response**, including static files, 404s, the 503, 500s and SSE (`securityHeaders` in `src/http.js`):
  - `Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self' <Gemini Live origin>; base-uri 'none'; form-action 'none'; frame-ancestors 'self'`. The Gemini Live origin is `wss://generativelanguage.googleapis.com` in production, derived from `CODE_LIVE_GEMINI_BASE`.

    | directive | what it lets through |
    |---|---|
    | `script-src 'self'` | the bundle, `theme-init.js`, the host bridge `../../pluginBridge.js`, and the `mic-worklet.js` AudioWorklet (`audioWorklet.addModule` is governed by `script-src`, not `worker-src`) |
    | `style-src 'self'` | the built CSS and the host sheet `../../pluginTheme.css`. No `'unsafe-inline'`: nothing on the page injects a `<style>` element or a style attribute |
    | `font-src 'self'` | the host's Geist fonts (`/pluginTheme/fonts/…`, same origin) |
    | `connect-src 'self' <Gemini Live origin>` | `api/*` fetches, the `api/events` SSE, and the page's direct Gemini Live WebSocket |
    | (none for images or media) | the page loads no image (icons are inline SVG elements); playback is Web Audio, which needs no `media-src`; the microphone is a permission, not a CSP fetch |
  - `X-Content-Type-Options: nosniff`
  - `Referrer-Policy: no-referrer`
  - `Cache-Control: no-store`
- **Request bodies** (routes that take one):
  - must be `content-type: application/json`, else `415 UNSUPPORTED_MEDIA_TYPE`;
  - at most 64 KB, else `413 BODY_TOO_LARGE`;
  - a JSON object, else `400 INVALID_JSON`.
- **Errors** are `{"error": "<message>", "code": "<CODE>"}`. Codes map to HTTP status as `STATUS_BY_CODE` in `server.js` defines. An unexpected error is `500 {"error":"internal error","code":"INTERNAL_ERROR"}`, logged server-side.
- **Malformed request target:** a request target that does not parse as a path (e.g. `//`, which the host's proxy forwards for `/plugins/code-live//`) gets `400 {"error":"malformed request target","code":"BAD_REQUEST"}`, with the headers above.
- **Static files:** the built UI in `frontend/dist`. A file at the dist root or in `assets/` (one level) whose name matches `SERVED_NAME` in `src/http.js` (letters, digits, `_` and `-`, then `.html`, `.js` or `.css`; so no `.map` file) is served at `/<name>` or `/assets/<name>`; `/` serves `index.html`. The list is read once at startup, so no request path touches the filesystem. Anything else is `404 {"error":"not found","code":"NOT_FOUND"}`: there is no SPA fallback, so the host URLs `/pluginBridge.js` and `/pluginTheme.css` 404 standalone.
- **UI not built:** while `frontend/dist/index.html` is missing (at startup), `GET`/`HEAD` `/` and `/index.html` answer `503 text/plain; charset=utf-8` `UI not built — run npm install`; nothing else of the dist is served, and the API and `/api/health` stay up.
- **The page's URLs:** every request to the backend is relative (`api/…`, assets), because the page lives under `/plugins/code-live/` in code-conductor. The host links are `../../pluginBridge.js` and `../../pluginTheme.css`: the page is served only at `/plugins/code-live/`, so they reach the host root under whatever prefix cc is served at. The one absolute URL is the Gemini Live WebSocket the page opens directly (`wsUrl` from the token), whose origin is in `connect-src`.
- The API key is never returned by any route.

## Routes

The route table is `ROUTES` in `src/routes.js`.

| method | path | request | response |
|---|---|---|---|
| GET | `/api/health` | none | `{ok:true}`; the host's readiness probe |
| GET | `/api/settings` | none | `{apiKey:{set:boolean, tail:string\|null}, voice:string\|null, customPrompt:string, customPromptMax:number}` (tail = last 4 chars; `customPromptMax` is `CUSTOM_PROMPT_MAX` in `src/prefsStore.js`) |
| GET | `/api/voices` | none | `{voices:[{name, style}]}` (`VOICES` in `src/voices.js`) |
| PUT | `/api/settings/voice` | `{voice:string\|null}` | `{voice, customPrompt}`. `null` is the model's default. `400 UNKNOWN_VOICE` unless it is exactly a `VOICES` name |
| PUT | `/api/settings/custom-prompt` | `{customPrompt:string}` | `{voice, customPrompt}` with the text stored: line endings turned into `\n` and trimmed. `400 INVALID_PROMPT` when it is not a string, is longer than `CUSTOM_PROMPT_MAX` after that, or contains a control character (anything below U+0020 except `\t` and `\n`, and U+007F) | 
| PUT | `/api/settings/api-key` | `{apiKey:string}` | `{apiKey:{set,tail}}`. `400 INVALID_KEY` unless it is 20–512 printable non-space ASCII characters after trimming (the message never echoes the value) |
| DELETE | `/api/settings/api-key` | none | `{apiKey:{set:false, tail:null}}` |
| GET | `/api/models` | none | `{models:[{id, label, hint?}]}`; `hint` is present only for models that have one in `MODELS` |
| POST | `/api/token` | `{model:string, resumeHandle?:string}` | `{token, wsUrl, model, expireTime}`; see [Token minting](#token-minting) |
| POST | `/api/tools/call` | `{name:string, args?:object}` | always `200` with the [tool result](#tool-results); `400 INVALID_ARGS` only when `name` is not a string |
| GET | `/api/events` | none | SSE stream; see below |

### `POST /api/token` errors

| status | code | when |
|---|---|---|
| 400 | `UNKNOWN_MODEL` | `model` is not a pinned model id |
| 400 | `INVALID_ARGS` | `resumeHandle` fails `/^[A-Za-z0-9_-]{1,256}$/` |
| 409 | `NO_API_KEY` | no key stored |
| 502 | `GEMINI_ERROR` | the mint failed; the message is `Gemini token mint failed (<status>): <upstream error.message>`. Any run of 8+ characters copied from the key is replaced with `[redacted]`. Upstream headers and body are never forwarded |
| 500 | `STORE_CORRUPT` | `secrets.json` is unreadable JSON or lacks `geminiApiKey`, or `preferences.json` is malformed (see [architecture](architecture.md#on-disk-state)) |

## SSE: `GET /api/events`

Each frame is `id: <boot>-<n>` / `event: <name>` / `data: <json>`. `<boot>` is random per backend process.

| event | data | sent |
|---|---|---|
| `host` | `{connected:boolean}` | on connect (no id), and when the backend's host `/ws` link opens or closes |
| `announce` | `{sessionId, title, text, turnSeq, isError, ask, truncated?, messageKeys?}` | when an announced conductor finishes a turn (`sessionId` names it). `text` is at most `MAX_TEXT` chars, or `(turn finished with no text reply)`. `ask` is `{kind:"question", count, truncated?, dropped?}` (AskUserQuestion pending; `text` holds the `--- questions ---` section; `truncated:true` means its lines were shortened to fit `MAX_TEXT` chars, and `dropped:true` that whole trailing lines (options, or questions) are missing and the last line says how many), `{kind:"plan", planPath:string\|null}` (ExitPlanMode pending), or `null`. Separately, `truncated:true` with `messageKeys` (the `messageKey` of each message the text was assembled from, to read each whole) is present whenever the assembled text was cut at `MAX_TEXT` (long prose, a plan pending or auto-approved with `ask:null`, or both) or the turn's start was out of reach, so the text may lack its first messages; `messageKeys` may then be empty and the footer says to read the newest messages. `ask.truncated` is only about a questions section |

- **Replay:** the backend keeps the last 20 id-bearing events.
  - A request with `Last-Event-ID` from this process gets every ring event after it.
  - A `Last-Event-ID` from a different process (other `<boot>`) gets the whole ring.
  - A request without `Last-Event-ID` gets no ring events.
  - The id is read from the `Last-Event-ID` header, or, when the header is absent or empty, from the `lastEventId` query parameter (`GET api/events?lastEventId=<id>`). The page uses the query after it re-creates its EventSource, which cannot set a header. When both are sent, the header wins.
- Keepalive is a `: ping` comment every 25 s.

## Tools

The declarations are `DECLARATIONS` in `src/tools.js`, with parameter types in Gemini schema form (`OBJECT`/`STRING`/`INTEGER`). For `gemini-3.8-live-extended-thinking`, each declaration also carries `behavior: "NON_BLOCKING"`: the model rejects blocking declarations and supports no function `scheduling`, so the `toolResponse` never carries one ([model page](https://ai.google.dev/gemini-api/docs/models/gemini-3.8-live-extended-thinking)).

| name | parameters |
|---|---|
| `list_conductor_sessions` | none |
| `create_conductor_session` | none |
| `watch_conductor_session` | `sessions` ARRAY of STRING (required, non-empty; each a conductor id or exact title) |
| `send_to_conductor` | `session` STRING (required), `text` STRING (required, non-empty) |
| `read_conductor_messages` | `session` STRING (required), `count` INTEGER (optional, 1–10), `before` STRING (optional, a `messageKey`), `messageKey` STRING (optional), `part` INTEGER (optional, from 1) |
| `answer_conductor_question` | `session` STRING (required), `answers` ARRAY (required) of OBJECT `{choices: ARRAY<STRING>, text: STRING, note: STRING}`; entry *n* answers question *n*. A choice is an option number or its words (numbers are also accepted) |
| `approve_conductor_plan` | `session` STRING (required), `confirmed` BOOLEAN (required; must be `true`), `feedback` STRING (optional) |
| `reject_conductor_plan` | `session` STRING (required), `feedback` STRING (optional) |

`read_conductor_messages` argument rules (all `INVALID_ARGS`, before any host request): `part` needs `messageKey`; `messageKey` excludes `count` and `before`; `messageKey` and `before` must parse as `<seq>-<msgId>`; `part` must be an integer of at least 1.

`session`, or each `sessions` entry, is a conductor id or an exact title, case-insensitive. A missing, empty or whitespace-only `session` is `INVALID_ARGS`, and a non-string one is `INVALID_ARGS` too, both before any host request. `sessions` is `INVALID_ARGS` when it is missing or empty, is not an array (a bare string included), or has an entry that is not a string or is blank, or has more than 100 entries (`MAX_WATCH_SESSIONS` in `src/tools.js`), all before any host request. A tool acts only on the conductor it names. `watch_conductor_session`, `send_to_conductor`, `create_conductor_session`, `answer_conductor_question`, `approve_conductor_plan` and `reject_conductor_plan` also add that conductor to the announced set (see [Announced conductors](features.md#announced-conductors)).

### Tool results

A session summary is `{sessionId, title, status, lastResponseAt}`. `status` is the host's run state, derived from the `GET /api/instances` row fields `status`, `displayStatus`, `awaitingWake` and `waitingOnJob` (`summarize` in `src/hostEvents.js`), mirroring the host UI's own run label. `title` is the instance title, else the first prompt cut to 60 chars (`…` suffix), else `Untitled conductor`.

| host row: `displayStatus`, else `status` | reported `status` |
|---|---|
| `idle`, `awaitingWake` true, any `waitingOnJob` | `on a worker`: waiting on a worker's turn; a worker wins over a job |
| `idle`, `awaitingWake` false, `waitingOnJob` true | `on a job`: a background Bash job runs on the conductor or on a live session it owns |
| `idle`, `awaitingWake` false, `waitingOnJob` false or absent | `idle`: nothing is in flight |
| `running` (an idle session with background subagents) or `turn`, any `awaitingWake` / `waitingOnJob` | `running` |
| `spawning`, `exited`, `crashed`, any `awaitingWake` / `waitingOnJob` | unchanged |

| tool | success |
|---|---|
| `list_conductor_sessions` | `{ok:true, sessions:[summary]}` |
| `create_conductor_session` | `{ok:true, session:summary}` |
| `watch_conductor_session` | `{ok:true, results:[…]}` with one entry per distinct conductor, in the order of first mention (a conductor named twice is reported once). A success entry is `{ok:true, sessionId, title, status, note}`: `status` is the run state above, read again after that conductor's baseline is set (the first row's if it vanished meanwhile). `note` is one of: idle (its next finished turn is announced; `read_conductor_messages` reads its latest reply); still working, for `running`, `on a worker` and `on a job` (its reply is announced when it finishes; this covers a conductor that turns held during the watch); no longer listed, when the re-read finds it gone (nothing will be announced); or a neutral note for any other status (`crashed`, `spawning`, …). A failure entry is `{ok:false, session, code, message}` for an unknown, ambiguous or worker entry (its `message` names neither the entry nor the conductors; `list_conductor_sessions` lists them), or a host failure while watching that conductor; the other entries are still watched. A failed shared lookup is the usual failed result |
| `send_to_conductor` | `{ok:true, sessionId, title, delivered:true, note:"The reply will be announced when the conductor finishes its turn."}` |
| `read_conductor_messages` (listing) | `{ok:true, sessionId, title, messages:[{messageKey, text, totalChars, hasPlan?, planPath?, questionCount?, questionsTruncated?, questionsDropped?, truncated?}], hint?, nextBefore?}`: oldest first, each `text` ≤ `MAX_TEXT` chars (`src/hostEvents.js`). See [reading messages](#reading-messages) |
| `read_conductor_messages` (with `messageKey`) | `{ok:true, sessionId, title, messageKey, part, parts, totalChars, text, inProgress?, hasPlan?, planPath?, questionCount?}`: `text` is part `part` of `parts`, each at most `PART_CHARS` (`src/hostEvents.js`); the parts joined are the whole message body |
| `answer_conductor_question` | `{ok:true, sessionId, title, delivered:true, answered:[{question, answer}], note}`; `question` is 1-based and `answer` is the label list or the free text that was sent |
| `approve_conductor_plan` | `{ok:true, sessionId, title, mode, delivered:true, note}`; `mode` is the host's reported mode (`bypassPermissions`) |
| `reject_conductor_plan` | same shape as approve; `mode` stays `plan` |

Failures are `{ok:false, code, message}`:

| code | meaning |
|---|---|
| `INVALID_ARGS` | argument type or bounds wrong, `session`/`sessions` missing, or `args` not an object |
| `UNKNOWN_TOOL` | no such tool |
| `SESSION_GONE` | the host 404s the session |
| `NOT_A_CONDUCTOR` | the id names a worker session; nothing is sent to it |
| `UNKNOWN_SESSION` | no conductor matches; the message lists the available ones |
| `AMBIGUOUS_SESSION` | several conductors share the title; the message lists their ids |
| `HOST_UNAVAILABLE` | the host is unreachable, or the `/ws` link is not open (prompts are not queued) |
| `HOST_HTTP_ERROR` | the host returned a non-2xx other than 404 |
| `HOST_REFUSED` | the prompt ack was `ok:false` (e.g. `not running`) |
| `ACK_TIMEOUT` | no ack within 10 s |
| `HOST_DISCONNECTED` | the `/ws` link dropped before the ack |
| `SESSION_NOT_READY` | the conductor row has no host session id yet (still spawning) |
| `NO_PENDING_QUESTION` | the named conductor's row shows no unanswered tool question; the message starts with its title |
| `NO_PENDING_PLAN` | the named conductor's row shows no unanswered tool plan, or its latest events hold no `plan_request` whose turn has ended; the message starts with its title and says which |
| `MESSAGE_NOT_FOUND` | the key's message is not where its seq points: evicted from the current segment, renumbered by a respawn, a sub-agent's, or never existed. The message says to list the messages again |
| `MESSAGES_NOT_REACHED` | a listing found no whole message within the newest events it can reach, and the host has older events (or the newest message is longer than the read reaches) |
| `MESSAGE_TOO_LONG` | a keyed message does not close within `MAX_MESSAGE_PAGES` pages, so it cannot be read whole |
| `NO_SUCH_PART` | `part` is past the last part; carries `expected` (the number of parts) and `got` |
| `CONFIRMATION_REQUIRED` | `approve_conductor_plan` without `confirmed: true` |
| `INVALID_OPTION` | a choice matches no option, or several; carries `question` and `offered` |
| `NOT_MULTISELECT` | several choices for a question the host treats as single-choice (only when its options could not be read first); carries the 1-based `question` |
| `TOO_MANY_CHOICES` | several choices for a single-choice question; carries `question` and `offered` |
| `ANSWER_COUNT_MISMATCH` | more answer entries than questions |
| `HOST_MCP_ERROR` | `/mcp` returned a JSON-RPC error, an `isError` result, or an unreadable result; the message carries the host's text |
| `HOST_TIMEOUT` | `/mcp` did not answer within 10 s. For answer, approve and reject the message says the call may have been delivered: do not resend without checking |
| host refusal codes | a soft refusal from the host's tool, passed through with its code and reason, e.g. `SESSION_NOT_LIVE`, `NO_PENDING_QUESTION`, `EMPTY_ANSWER` |
| `INTERNAL_ERROR` | unexpected failure (logged) |

### Reading messages

Reads use the events route only (`GET /api/instances/:id/events`) and need no host session id. `assembleMessages` (`src/eventMessages.js`) rebuilds the messages from the events of one pass, the way the host's own reconstruction does:

- **Grouping:** top-level events (no `parentToolUseId`, with a numeric `_seq`) sharing a `msgId` are one message. A message is kept only when it has prose, narration, a plan or questions.
- **Prose:** the text blocks of the message's `assistant_message` envelopes joined with `''`, else its `text_delta` chunks per `blockIdx` (events replayed from disk carry no envelope).
- **Narration:** `thinking_delta` events flagged `narration`, each block trimmed, joined with a blank line.
- **Plan and questions:** a `plan_request` (auto-approved included) or `user_question` attaches to the message that owns its `toolUseId` (the `ExitPlanMode` / `AskUserQuestion` `tool_use`), else to the latest message before it.
- **Body:** the segments in the order their blocks first occurred, joined with newlines: the prose, `--- narration ---` and its text, a `--- plan ---` / `--- plan · saved to <path> ---` section, a `--- questions ---` section (`N. <question> (multiSelect: <bool>) · header: <h>`, then `   - <label>: <description>` per option).
- **`messageKey`:** `<seq>-<msgId>`, where seq is the `_seq` of the first event carrying the message's `msgId`, of any kind. The seq is only a lookup hint: a respawn renumbers the stream and keeps the `msgId`, so a read checks the `msgId` and that the message starts at that seq, else `MESSAGE_NOT_FOUND`.

**Listing** (no `messageKey`):
- **No `count`, no `before`:** the latest message, bonded back within its own turn (counted by `turn_end`) to the nearest plan or questions message, so `messages` can hold several entries. A turn with none gives the last message alone.
- **Explicit `count`:** exactly that many messages, literally and without bonding.
- **`before`:** the messages before that key (one, or `count`). `nextBefore` is the oldest listed `messageKey`, present when older messages may exist, to pass as `before`.
- A listing reads back up to `MAX_MESSAGE_PAGES` pages of `EVENTS_PAGE` events (`src/eventPages.js`), stopping as soon as it holds the messages asked for. When the host has older events than the window holds, the oldest message in it is left out unless its `message_start` is in the window, because the window may begin inside it on any of its events (events replayed from disk carry no `message_start`, so their oldest message is left out until the read reaches the beginning); a message that opened inside the window is whole and is listed. A default read that bonded no plan or questions keeps reading while the turn's start is out of the window, or while the message left out belongs to the last message's own turn (it may be the plan or questions to bond with); if the bound stops it first, the result carries a `hint` that older messages of the turn may exist. A window with no whole message and older events behind it is refused with `MESSAGES_NOT_REACHED`, never an empty list.
- Each `text` is the body, cut when over `MAX_TEXT` chars: a trailing questions section stays whole and the prose before it is cut. A questions section that alone exceeds `MAX_TEXT` chars is shortened line by line (every line capped at 160, then 80, 40 and 20 chars until it fits, so descriptions go first but a label longer than the cap is cut too) and the message gets `questionsTruncated:true`. If even 20-char lines do not fit, trailing lines are dropped whole, the section ends with `… N more line(s) not shown`, and the message also gets `questionsDropped:true`. Anything else is cut from the end.
- `totalChars` is the body's full length. `truncated:true` means the shown `text` is shorter than the body, and the result then has a `hint` saying to read each such message whole with its `messageKey`.
- `hasPlan`, `planPath` and `questionCount` appear only on the message that carries them.

**One message** (`messageKey`, optional `part`):
- The events from one before the key's seq are read forward, up to `MAX_MESSAGE_PAGES` pages, until the message is closed (a turn end, or another message, follows) and every plan or question it asked has its event. The one earlier event lets a key whose seq now lies inside the same message be refused.
- A message that does not close within the bound is refused with `MESSAGE_TOO_LONG`, never returned as a fragment. A message still being written is returned as what has arrived, with `inProgress:true` (the system prompt tells Gemini to say it is not final); `parts` and `totalChars` then describe that body.
- `textParts` (`src/hostEvents.js`) splits the body into parts of at most `PART_CHARS` whose concatenation is exactly the body. A part ends after a newline when one lies in the back half of its window, else it is cut at the limit.
- `part` defaults to 1; a part past `parts` is `NO_SUCH_PART`.

### Answering and deciding

- **Pending gates** use the session row's `awaitingUser` / `awaitingUserSource`, because the host's `answer_question` and `approve_plan` do not check that anything is pending. A question needs `awaitingUser === "question"` and `awaitingUserSource === "tool"`. A plan needs `"plan"` and `"tool"`, and the newest unanswered `plan_request` in the events with the `turn_end` that ended its turn.
- **Choice resolution**, first match wins: exact label, option number (`2`, `option 2`), label equal after folding case, whitespace and punctuation, equal with a trailing parenthetical such as ` (Recommended)` dropped, then a unique partial match. No match, or several at one step, is `INVALID_OPTION`.
- The question structure comes from the newest top-level (no `parentToolUseId`) `user_question` event (`GET /api/instances/:id/events`). If none is found, choices pass through to the host unchanged.
- **Retry:** when the host answers `INVALID_OPTION` with its `offered` labels, the spoken words are resolved once against those labels and the call is repeated once. A second refusal is returned as `INVALID_OPTION` with `question` and `offered`.
- **Approval:** `confirmed` must be exactly `true`, else `CONFIRMATION_REQUIRED` with no host call at all. The host switches a plan-mode conductor to `bypassPermissions` on approval. Reject keeps plan mode.
- **Announcements:** the ask being answered or decided is marked handled before the host write, so it is not announced while the host still shows it. A failed write (any error from the host call) undoes the mark and the ask is announced again.
- Missing trailing answer entries are skipped; extra entries are `ANSWER_COUNT_MISMATCH`.
- A failed result may add `question` (1-based), `offered` (labels) and, for `ANSWER_COUNT_MISMATCH`, `expected` and `got`.

## code-conductor host calls

All calls go to `$CONDUCTOR_URL`, with a 5 s timeout for REST.

| purpose | call |
|---|---|
| list sessions | `GET /api/instances`. Conductor rows have `project === ".conduct"` |
| create a conductor | `POST /api/projects/.conduct/ensure` (no body), then `POST /api/instances` with `{"project":".conduct","role":"conductor","mode":"bypassPermissions"}` → 201 summary |
| read events | `GET /api/instances/:id/events?limit=<EVENTS_PAGE>`, with `before=<seq>` (the page before it; `nextBefore` and `hasMore` in the reply) or `after=<seq>` (exclusive) for older or newer pages; a read makes at most `MAX_EVENT_PAGES` requests, or `MAX_MESSAGE_PAGES` for one that must reach a whole message (`src/eventPages.js`). Uses `kind`/`_seq`/`lastSeq`, `assistant_message.{msgId,message.content[].{type,text}}`, `text_delta.{msgId,blockIdx,text}`, `thinking_delta.{msgId,blockIdx,text,narration}`, `tool_use.{msgId,toolUseId,name}`, `turn_end.isError`, `user_question.{toolUseId,questions}` and `plan_request.{toolUseId,plan,planPath,autoApproved}`. Events with `parentToolUseId` (sub-agents) and events without `_seq` (`history_gap`) are ignored. Events below the in-memory ring come from disk and carry no `assistant_message` |
| send a prompt | WS `/ws`: `{"t":"prompt","id":"<instance id>","text":"…","reqId":"code-live-<n>"}` → `{"t":"ack","reqId","ok","error"?}` |
| instance list changed, turn ends | WS `/ws` broadcast, the bare hint `{"t":"instances"}`, sent on every status flip. Only its arrival matters: the rows are re-read over REST. The host sends no turn-end frame: a turn end is that hint, after which the row's `liveTurnEnds` has increased. A stop-interrupted or nudge-chain turn ends with a hint but no `liveTurnEnds` increase, so, when it is the only new turn, the hint does not announce it. If a counted turn precedes it unannounced, the next full pass announces only the newest turn. Other frame types are ignored |
| instance row fields used | `id`, `project`, `sessionId` (the host's public session id, `null` while spawning; the `/mcp` handle for the write tools), `awaitingUser` (`"question"` \| `"plan"`), `awaitingUserSource` (`"tool"` for AskUserQuestion / ExitPlanMode), `lastResponseAt`, `liveTurnEnds` (the host's count of finished turns), plus the status fields above. A conductor is settled when its run state is `idle`: `status`/`displayStatus` idle, not `awaitingWake`, not `waitingOnJob` |
| MCP tools (writes only) | `POST /mcp`, 10 s timeout, stateless: one `{"jsonrpc":"2.0","id":<n>,"method":"tools/call","params":{"name","arguments"}}` per request, no `initialize`. Only `src/hostMcp.js` makes it |

### `/mcp` tools

The reply is `{result:{content:[{type:"text",text}…], isError?}}` or `{error:{code,message}}`. A soft refusal is `content[0]` holding JSON `{ok:false, code, reason, …}` with no `isError`; `isError:true` carries prose in `content[0]`. All `sessionId` arguments are the row's `sessionId`.

| tool | arguments | used for |
|---|---|---|
| `answer_question` | `sessionId`, `answers` (0-based, one per question: `{option}`, `{options}`, `{text}` or `{}`, plus optional `note`) | answering; refusals `INVALID_OPTION` (with `questionIndex`, 0-based, and `offered`), `NOT_MULTISELECT`, `ANSWER_COUNT_MISMATCH`, `EMPTY_ANSWER` |
| `approve_plan` | `sessionId`, optional `feedback` | approving; returns `{sessionId, mode, sentText}` |
| `reject_plan` | `sessionId`, optional `feedback` | rejecting; returns `{sessionId, mode, sentText}` |

## Gemini

### Token minting

`POST <base>/v1beta/auth_tokens`, headers `x-goog-api-key: <key>` and `content-type: application/json`:

```json
{"uses":1,
 "expireTime":"<now+30 min, YYYY-MM-DDTHH:MM:SSZ>",
 "newSessionExpireTime":"<now+60 s>",
 "bidiGenerateContentSetup":{
   "model":"models/<id>",
   "generationConfig":{"responseModalities":["AUDIO"], "thinkingConfig":{"thinkingLevel":"low"},
     "speechConfig":{"voiceConfig":{"prebuiltVoiceConfig":{"voiceName":"<voice>"}}}},
   "systemInstruction":{"parts":[{"text":"<SYSTEM_PROMPT, then any custom instructions>"}]},
   "tools":[{"functionDeclarations":[…DECLARATIONS…]}],
   "inputAudioTranscription":{}, "outputAudioTranscription":{},
   "sessionResumption":{} ,
   "contextWindowCompression":{"slidingWindow":{}}}}
```

- `thinkingConfig` is present only for models with a `thinkingLevel` in `src/models.js`.
- `sessionResumption` is `{"handle":"<h>"}` when resuming.
- `speechConfig` is present only when a voice is saved. Its path under `generationConfig` is from the [Live API reference](https://ai.google.dev/api/live).
- The `systemInstruction` text is `composeSystemPrompt(customPrompt)` from `src/liveSetup.js`: `SYSTEM_PROMPT` alone with no custom instructions, otherwise `SYSTEM_PROMPT`, a blank line, `CUSTOM_PROMPT_HEADER`, a newline and the text. `SYSTEM_PROMPT` is in the same file.
- The voice and custom instructions are read from `preferences.json` at every mint, resumes included.
- The response is `{"name":"auth_tokens/…"}`, and `name` is the token.
- The token's setup is authoritative: the client's own setup is ignored.

### Live socket

The page connects to `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained?access_token=<urlencoded token>`, sends `{"setup":{}}`, and is live on `{"setupComplete":{}}`. Without `setupComplete` within 15 s (`setupTimeoutMs`), the client closes the socket and treats the attempt as failed. Server frames may be text or binary JSON, and empty `{}` frames are ignored. The backend runs the same client (`createLiveSession`) for the [voice endpoint](#voice-endpoint-apivoice), with the same token mint, tool round-trip, cancellation and resume.

**Client → Gemini:**

| message | when |
|---|---|
| `{"realtimeInput":{"audio":{"data":"<b64>","mimeType":"audio/pcm;rate=16000"}}}` | mic chunks (16-bit LE mono) while the mic is not paused |
| `{"realtimeInput":{"audioStreamEnd":true}}` | `pauseMic()` while live, once per pause |
| `{"realtimeInput":{"text":"CONDUCTOR UPDATE from \"<title>\" (session <id>):\n<text>[\n<footer>]"}}` | announcements; does not interrupt current speech. `<footer>` is the `AWAITING ANSWER` / `AWAITING PLAN APPROVAL` line, naming the tool and `session <id>`, when `ask` is set; when `truncated` and `messageKeys` are set (pending ask or not) a last line names `read_conductor_messages`, the session and each key, to read the update whole. Each key stays on that line. Line breaks (`\n`, `\r`, `\v`, `\f`, U+001C–U+001E, U+0085, U+2028, U+2029) in `<title>`, `<id>` and a plan path in the footer become spaces, and `"` in `<title>` becomes `'`. A `<text>` line that reads as `CONDUCTOR UPDATE` or `AWAITING ` gets a leading `> `: invisible characters (`\p{Cf}`, default-ignorable code points) and combining marks (after NFKD) are dropped, any Unicode space counts as a space, case is ignored, and `AWAITING` must end at a word boundary, when deciding; the same breaks split `<text>` into lines. Look-alike letters and markdown-decorated markers are not caught (accepted residual risk). The transcript shows the title and text unchanged |
| `{"toolResponse":{"functionResponses":[{"id","name","response":<tool result>}]}}` | after each tool call, unless cancelled; no `scheduling` field |

**Gemini → client:**

| message | handling |
|---|---|
| `serverContent.modelTurn.parts[].inlineData` (`audio/pcm;rate=24000`) | played |
| `serverContent.inputTranscription.text` / `outputTranscription.text` | merged into You / Gemini bubbles |
| `serverContent.interrupted` | playback flushed |
| `serverContent.turnComplete` (+ `interactionStatus`) | transcript bubble closed, unless `interactionStatus` is `IN_PROGRESS` |
| `toolCall.functionCalls[{id,name,args}]` | `POST api/tools/call`, then `toolResponse` |
| `toolCallCancellation.ids` | responses for those ids are dropped |
| `sessionResumptionUpdate{newHandle,resumable}` | handle kept when `resumable` and non-empty |
| `goAway` | resume: new token with the handle, new socket (old one closed with 1000) |

## Voice endpoint: `/api/voice`

A WebSocket for a thin audio client (a voice client: a Wear OS watch, a phone, a Pi, a CLI). The backend holds the Gemini Live session; the client carries PCM and receives JSON events, live transcripts included. The session has the page's model catalog, voice, custom instructions, tools, system prompt and spoken conductor updates. Handled by `src/voiceUpgrade.js` (gate, keepalive, backpressure), `src/voiceBridge.js` (session) and `src/voiceProtocol.js` (constants, request parse).

**URL:** `wss://<node>.ts.net[:<funnelPort>]/plugins/code-live/api/voice[?model=<id>][&client=<label>]` through a Tailscale Funnel and the code-conductor plugin proxy; the port is omitted on 443. Standalone or local: `ws://127.0.0.1:<PORT>/api/voice`.

**Reachability, per hop:**

| hop | effect on the client |
|---|---|
| Tailscale Funnel | ends TLS; the client must trust the node's certificate |
| code-hub auth proxy (the share's front door) | checks `Authorization: Basic` on the upgrade (`401` otherwise), then forwards every header unchanged, so the header reaches code-live |
| code-conductor upgrade guard | an upgrade with no `Origin` header passes; a mismatched `Origin` is refused |
| code-conductor plugin proxy | forwards the upgrade to the backend with the `/plugins/code-live` prefix stripped; `404` for a bad path, `503` when the backend is not running |

**Request headers:**

| header | required | value |
|---|---|---|
| `Authorization` | through the Funnel | `Basic base64(<share user>:<share password>)` |
| `X-Code-Live-Resume` | only to resume | the `resumeToken` of the last `ready` (`RESUME_HEADER`; it stays out of the URL) |
| `Origin` | **must be absent** | any `Origin` is refused `403` (WebSockets skip CORS, so a browser page must not reach the endpoint) |

**Query:**
- `model` (optional): an id from `GET api/models`, default `MODELS[0].id`. It is ignored on a successful resume.
- `client` (optional): a label naming the client in the backend's log lines, e.g. `watch`. It must match `CLIENT_LABEL_RE` (`src/voiceProtocol.js`: 1–32 of `A–Z a–z 0–9 . _ -`), else the upgrade is refused `400`; a repeated `client` param is refused `400` too, whatever its values. It carries no authority: it does not select, resume or protect a session. A resume may send a different label; the session takes the latest.

No subprotocol, no compression. The server pings every 20 s (`pingIntervalMs`); a peer that misses a pong is dropped and can resume.

**Handshake refusals (HTTP, before the upgrade):**

| status | from | when |
|---|---|---|
| `401` | code-hub | missing or wrong Basic credentials |
| `404` | backend, code-conductor | wrong path (`/api/watch` included); unknown plugin |
| `403` | backend, code-conductor | an `Origin` header |
| `400` | backend | a request target that does not parse; a `client` that fails `CLIENT_LABEL_RE`; more than one `client` param |
| `400` / `426` | `ws` | malformed WebSocket handshake |
| `503` | code-conductor | the backend is not running |

**Retrying a refused handshake:** a `5xx` from any hop (code-conductor's `503` while the backend starts, `502`/`504` from the Funnel or code-hub) is retryable with back-off; a `4xx` is not.

**Client → server:**

| frame | content |
|---|---|
| binary | raw PCM16 little-endian mono at **16 000 Hz**; 100 ms = 3200 bytes recommended. Accepted: an even length of 2 … `MAX_AUDIO_FRAME_BYTES` (16 000, 500 ms). Audio sent before `ready`, or during `state: reconnecting`, is discarded. Audio is held to real time: `AUDIO_BYTES_PER_SEC` (32 000 B/s) with a burst of `AUDIO_BURST_BYTES` (64 000 B); a frame that exceeds the allowance is dropped without a reply |
| text | not accepted, whatever it holds (JSON or not): close `1003` with reason `TEXT_NOT_SUPPORTED` (`TEXT_FRAME_REASON`). Nothing of it reaches Gemini, and the session ends. A text frame over `MAX_AUDIO_FRAME_BYTES` closes `1009`, like any frame |
| close `1000` | the user hung up: the session ends and is not resumable |

**Server → client:**

| frame | when / meaning |
|---|---|
| binary | Gemini audio: raw PCM16 LE mono at **24 000 Hz**, one frame per Gemini audio part, variable size, in play order. It can arrive faster than real time |
| `{"type":"ready","resumeToken":"<43 chars>","model":"<id>","resumed":<bool>,"inputRate":16000,"outputRate":24000}` | the session is live. The token replaces any earlier one. `resumed:true`: the session was reopened with the stored resumption handle; `false`: a new conversation |
| `{"type":"state","state":"reconnecting"}` / `{"type":"state","state":"live"}` | Gemini's connection recycle (about every 10 minutes, or an unexpected close with a handle) and its recovery; audio is dropped meanwhile |
| `{"type":"speaking"}` | before the first audio frame of a model turn |
| `{"type":"transcript","role":"user"\|"model","text":"<chunk>"}` | live transcription: `user` is the client's speech as Gemini heard it, `model` is Gemini's speech. See [Captions](#captions) |
| `{"type":"turn_complete"}` | the model turn ended; not sent for `interactionStatus: IN_PROGRESS` |
| `{"type":"interrupted"}` | the user barged in: drop all queued and playing audio received so far (one socket is ordered, so everything before this frame is stale) |
| `{"type":"tool","phase":"start","id","name"}` | a [tool](#tools) is running |
| `{"type":"tool","phase":"end","id","name","ok":<bool>[,"code"]}` | it finished; `code` is the [tool error code](#tool-results) when `ok` is false. No args or results are sent |
| `{"type":"tool","phase":"cancelled","ids":[…]}` | Gemini cancelled those calls |
| `{"type":"error","code","message"[,"retryAfterMs"]}` | always followed by a close. `code`: `NO_API_KEY`, `GEMINI_ERROR`, `UNKNOWN_MODEL` (from the token mint), `SESSION_LOST`, `INTERNAL_ERROR`, `RATE_LIMITED`. `RATE_LIMITED` and `INTERNAL_ERROR` come from the endpoint, not the Live session, and both `message`s are fixed text; only `RATE_LIMITED` carries `retryAfterMs` (integer ms; see the connection-rate cap). For every other code `message` is the detail the Live client surfaced. For `NO_API_KEY`, `GEMINI_ERROR` and `UNKNOWN_MODEL` (and a failed resume, which wraps a mint error) it is the token-mint error, built by `src/gemini.js` with the API key scrubbed out. For a Live close it is built from Gemini's close code and reason (`Gemini closed the connection (<code>: <reason>)`); that path has no scrubbing, since the Live connection holds only the ephemeral token and never the key |

A client ignores unknown `type` values.

### Captions

- **Chunks are increments.** `text` is a non-empty string exactly as Gemini sent it (no trimming: a chunk may start with a space). Append it to the open caption of its `role`.
- **Two independent captions, one per role.** Never merge chunks across roles. Gemini does not order the user's transcription against the model's output, so `user` chunks can arrive after the reply's `speaking`, audio or `model` chunks.
- **No chunk is marked final.** Gemini gives transcription no final marker. A caption is open from its first chunk until the next `turn_complete`, `interrupted`, `state` or `ready` frame, each of which closes **both** captions; the next chunk of a role then opens a new one. Within one Gemini message the endpoint sends the transcript chunks before the `interrupted` or `turn_complete` it carries.
- **Late user chunks.** A `user` chunk that arrives after the closing `turn_complete` opens a new caption, which the next closer ends.
- **Live only.** Transcripts are never queued, stored or replayed: a chunk produced while no socket is attached is lost, and a resumed session does not resend the earlier turns.
- **Everything Gemini says aloud is captioned.** `model` captions include the spoken conductor updates (and the drop note) as well as replies to the user, so a `model` caption does not always answer something the user said.
- **Best effort.** A spoken turn may have no transcript, or one that differs from the audio.
- **After a local interrupt** (see Echo), the server keeps sending that turn's `model` chunks until its `turn_complete`, since it is not told. A client that hides the cut-off reply drops `model` chunks until the next closer.

**Close codes (server → client):**

| code | name | resumable | the client should |
|---|---|---|---|
| 1000 | normal | no | reply to its own 1000 |
| 1001 | going away (backend stopping) | no (state is in memory) | reconnect fresh after a back-off |
| 1003 | `TEXT_NOT_SUPPORTED`: a text frame within `MAX_AUDIO_FRAME_BYTES` (close reason `TEXT_NOT_SUPPORTED`) | no | send no text frames |
| 1007 | empty or odd-length audio frame | no | fix the client |
| 1009 | any frame, text or binary, over `MAX_AUDIO_FRAME_BYTES` | no | fix the client |
| 1011 | internal error | no | reconnect fresh |
| 4400 | `BAD_REQUEST`: unknown `model` (after an `error` frame) | no | fix the request |
| 4409 | `SUPERSEDED`: another connection took over (a fresh connect, or a resume that reused the token) | no | stop; do not fight the newer one. On a connection the client has already abandoned, treat it as stale, not fatal |
| 4429 | `RATE_LIMITED`: more than `MAX_CONNECTS` (10) connections upgraded within `CONNECT_WINDOW_MS` (60 s), after an `error` frame `RATE_LIMITED` | no (nothing was started) | wait `retryAfterMs`, then resume with the same token; see the connection-rate cap |
| 4500 | `SESSION_FAILED` (after an `error` frame) | no | show `message`; reconnect fresh on the user's tap |
| 4508 | `SLOW_CONSUMER`: more than `maxBufferedBytes` (2 MiB) unsent | yes | resume; the close frame is best-effort, so the client may see only a dropped socket |
| 4509 | `UPSTREAM_STALLED`: the Gemini connection holds more than `MAX_UPSTREAM_BUFFERED_BYTES` (1 MiB) of unsent audio | yes | resume |

**Session, resume and queue:**

- **One session per backend process, whatever the client.** A connection without a matching token ends any existing session (an attached socket gets `4409`) and starts a new one.
- **Detach:** any socket loss other than a client close `1000` (no close frame, a missed pong, `4508`, `4509`, any other code from the client) closes the Gemini connection at once and keeps the resumption handle for `RESUME_GRACE_MS` (120 s).
- **Resume:** reconnect within that window with `X-Code-Live-Resume`.
  - **Token validity:** a token stays valid until the next `ready` is sent. The token is random, held in memory and never logged; each `ready` issues a new one and invalidates the previous.
  - **A drop between upgrade and `ready` does not spend the token:** present the same token again.
  - **A second use of the token while an earlier attempt is still connecting** supersedes the earlier attempt (`4409` to that earlier socket) and continues the same session. A client must treat a `4409` on a connection it has already abandoned as stale, not fatal.
  - An expired or unknown token (including one replaced by a later `ready`) is a fresh connection (`resumed:false`).
  - If Gemini refuses the handle, the endpoint starts one fresh session and reports `resumed:false`.
  - Suggested back-off: 0.5 s, 1 s, 2 s, 4 s … within the window, then a fresh connect.
- **After the window the server keeps no state and no bound** on fresh reconnects beyond the connection-rate cap below; how long to keep reconnecting is the client's choice.
- **Connection-rate cap:**
  - The cap counts every completed upgrade, fresh or resume, whether or not a Gemini token is minted (an attempt that ends in `UNKNOWN_MODEL` or `NO_API_KEY` counts although none is; most attempts do mint one), so a connect → drop loop spends one per cycle. At most `MAX_CONNECTS` (10) are accepted per rolling `CONNECT_WINDOW_MS` (60 s).
  - The client keeps its attempts to at most `MAX_CONNECTS` per rolling `CONNECT_WINDOW_MS` regardless of success, for example at least 6 s between attempts even after a `ready`.
  - A refused attempt gets an `error` frame `{"type":"error","code":"RATE_LIMITED","message":…,"retryAfterMs":<ms>}`, then close `4429`. `retryAfterMs` is the time until the oldest counted attempt leaves the window.
  - A refusal touches nothing: the session, its resume token and the grace timer are as they were. Wait `retryAfterMs`, then resume with the same token.
- **Upstream bounds:** inbound audio is held to real time (see above). If the Gemini connection's unsent backlog exceeds `MAX_UPSTREAM_BUFFERED_BYTES` the client is detached with close `4509` and can resume.
- **The server never closes with an unprompted `1000`.** It sends `1000` only to echo the client's own `1000`; every other server-initiated close uses a code in the table above.
- **Shutdown:** the server closes every client socket with `1001`, and terminates a socket whose peer has not finished closing after `CLOSE_GRACE_MS` (2 s).
- **Pings and compression:** a client-initiated ping is answered with a pong, and a `permessage-deflate` offer is declined (nothing is negotiated). Both are harmless.
- **Conductor updates** use `formatAnnouncement` (the text the page injects; see [Live socket](#live-socket)). Spoken at once while live; otherwise (connecting, reconnecting, detached) queued, at most `MAX_QUEUED_ANNOUNCEMENTS` (10) newest. On the next `live`, the endpoint sends `DROPPED_MARKER(n)` first when older ones were dropped (it starts with `code-live notice:` so it cannot pose as a conductor and asks only for reads), then the queue in order.
- **What a client reaches:** everything the page's voice reaches. Speech goes to the same Gemini session setup, so Gemini can call every [tool](#tools), approval included, against every live conductor. The only gates are the front door's Basic Auth and the `Origin` refusal.
- **Echo and interrupt:** the server does no echo handling, and the protocol has no echo, barge-in or interrupt message (Gemini Live has no explicit interrupt under automatic activity detection).
  - **Built-in speaker:** the client mutes its microphone while Gemini's audio plays and for a short tail after playback drains. It keeps sending silence frames at the normal cadence, so the server sees an unbroken audio stream. The user interrupts with a local action, which flushes playback, drops the rest of that turn's audio and reopens the microphone; the server is not told.
  - **Headset or earbuds:** the microphone stays open, and a spoken barge-in is Gemini's own activity detection, answered by an `interrupted` frame.
- **Never logged:** the request URL and query (except a `client` label that passed `CLIENT_LABEL_RE`), headers (`Authorization` included), the token, transcripts, and the content of any frame. Log lines are fixed strings, close codes and that label.
