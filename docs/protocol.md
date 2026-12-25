# Protocol

Interface contracts of the code-live backend, and the code-conductor and Gemini APIs it uses. The host's plugin proxy maps `/plugins/code-live/<x>` to the backend's `/<x>`, WebSocket upgrades included. The page uses only relative URLs, so the paths below are what the backend sees.

## Common rules

- **Headers on every response**, including static files, 404s, the 503, 500s and SSE (`securityHeaders` in `src/http.js`):
  - `Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'`.

    | directive | what it lets through |
    |---|---|
    | `script-src 'self'` | the bundle, `theme-init.js`, the host bridge `../../pluginBridge.js`, and the `mic-worklet.js` AudioWorklet (`audioWorklet.addModule` is governed by `script-src`, not `worker-src`) |
    | `style-src 'self'` | the built CSS and the host sheet `../../pluginTheme.css`. No `'unsafe-inline'`: nothing on the page injects a `<style>` element or a style attribute |
    | `font-src 'self'` | the host's Geist fonts (`/pluginTheme/fonts/…`, same origin) |
    | `connect-src 'self'` | `api/*` fetches, the `api/events` SSE and the `api/live` WebSocket. The page never reaches Gemini: only the backend does |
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
- **The page's URLs:** every request to the backend is relative (`api/…`, assets), because the page lives under `/plugins/code-live/` in code-conductor. The host links are `../../pluginBridge.js` and `../../pluginTheme.css`: the page is served only at `/plugins/code-live/`, so they reach the host root under whatever prefix cc is served at. The live socket is `api/live` resolved against the page's base URL, with `ws:` or `wss:` for the page's scheme (`liveUrl` in `frontend/src/lib/liveChannel.js`).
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
| GET | `/api/events` | none | SSE stream; see below |
| GET (upgrade) | `/api/live` | WebSocket | the live session; see [Live endpoint](#live-endpoint-apilive) |

## SSE: `GET /api/events`

Each frame is `id: <boot>-<n>` / `event: <name>` / `data: <json>`. `<boot>` is random per backend process.

| event | data | sent |
|---|---|---|
| `host` | `{connected:boolean}` | on connect (no id), and when the backend's host `/ws` link opens or closes |
| `announce` | `{id, sessionId, title, text, turnSeq, isError, ask, truncated?, messageKeys?}` | when an announced conductor finishes a turn (`sessionId` names it). `id` is `a-<boot>-<n>`, unique per update within a backend process; the same update also goes to every [live device](#live-endpoint-apilive) with the same `id`, and is kept in the session's catch-up; the page shows an id only while its transcript does not hold that id's entry, so each update appears exactly once whichever copy comes first, even after a catch-up removed the copy shown before it. `text` is at most `MAX_TEXT` chars, or `(turn finished with no text reply)`. `ask` is `{kind:"question", count, truncated?, dropped?}` (AskUserQuestion pending; `text` holds the `--- questions ---` section; `truncated:true` means its lines were shortened to fit `MAX_TEXT` chars, and `dropped:true` that whole trailing lines (options, or questions) are missing and the last line says how many), `{kind:"plan", planPath:string\|null}` (ExitPlanMode pending), or `null`. Separately, `truncated:true` with `messageKeys` (the `messageKey` of each message the text was assembled from, to read each whole) is present whenever the assembled text was cut at `MAX_TEXT` (long prose, a plan pending or auto-approved with `ask:null`, or both) or the turn's start was out of reach, so the text may lack its first messages; `messageKeys` may then be empty and the footer says to read the newest messages. `ask.truncated` is only about a questions section |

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
   "systemInstruction":{"parts":[{"text":"<SYSTEM_PROMPT, then any custom instructions, then any carried context>"}]},
   "tools":[{"functionDeclarations":[…DECLARATIONS…]}],
   "inputAudioTranscription":{}, "outputAudioTranscription":{},
   "sessionResumption":{} ,
   "contextWindowCompression":{"slidingWindow":{}}}}
```

- `thinkingConfig` is present only for models with a `thinkingLevel` in `src/models.js`.
- `sessionResumption` is `{"handle":"<h>"}` when resuming.
- `speechConfig` is present only when a voice is saved. Its path under `generationConfig` is from the [Live API reference](https://ai.google.dev/api/live).
- The `systemInstruction` text is `composeSystemPrompt(customPrompt, carried)` from `src/liveSetup.js`: `SYSTEM_PROMPT` alone with no custom instructions, otherwise `SYSTEM_PROMPT`, a blank line, `CUSTOM_PROMPT_HEADER`, a newline and the text. With carried context, a blank line, `CARRIED_CONTEXT_HEADER`, a newline, the carried text and a newline plus `CARRIED_CONTEXT_END` follow. Every line of the record starts with a fixed prefix (`User: `, `Assistant: `, `Assistant called `, `Result of `, `Update from conductor `; line breaks in speech and tool arguments become spaces). A line of a summary, or of a cut tail, that reads as an update header, an `AWAITING` footer or a delimiter of three dashes (any Unicode dash, read after NFKD and with combining marks and invisibles removed) gets a `> ` prefix (`neutralizeCarried`, `src/carryContext.js`). The cut reserves the 2 characters of that prefix, so the carried text is always within `MAX_CARRIED_CONTEXT_CHARS`. `SYSTEM_PROMPT` is in the same file.
- **Carried context** (`mintToken`'s `carried`, a string or `null`) is set only after a resume handle was rejected (see [Resume and fresh session](#resume-and-fresh-session)). It is passed on every later mint of that Gemini session, resumes included.
- The voice and custom instructions are read from `preferences.json` at every mint, resumes included.
- The response is `{"name":"auth_tokens/…"}`, and `name` is the token.
- The token's setup is authoritative: the client's own setup is ignored.
- Only the backend mints, for the live hub's own Live client; no route hands a token out.

**Mint failures** (`mintToken` in `src/gemini.js`, an error with a `code`):

| code | when |
|---|---|
| `UNKNOWN_MODEL` | the model is not a pinned model id |
| `INVALID_ARGS` | a resume handle fails `/^[A-Za-z0-9_-]{1,256}$/`, or `carried` is not a string of at most `MAX_CARRIED_CONTEXT_CHARS` (`src/carryContext.js`) plus a small marker allowance |
| `NO_API_KEY` | no key stored |
| `GEMINI_ERROR` | the mint failed; the message is `Gemini token mint failed (<status>): <upstream error.message>`. Any run of 8+ characters copied from the key is replaced with `[redacted]`. Upstream headers and body are never forwarded |
| `STORE_CORRUPT` | `secrets.json` is unreadable JSON or lacks `geminiApiKey`, or `preferences.json` is malformed (see [architecture](architecture.md#on-disk-state)) |

A mint failure fails the start (or the resume) and ends the session; `NO_API_KEY` and `GEMINI_ERROR` reach the devices as the `ended` frame's `code`.

### Summary call

When a resume handle is rejected, the backend summarizes the conversation with one non-live call (`summarize` in `src/gemini.js`):

- `POST <base>/v1beta/models/<SUMMARY_MODEL>:generateContent` (`SUMMARY_MODEL` is in `src/models.js`), headers `x-goog-api-key: <key>` and `content-type: application/json`. It uses the key itself: ephemeral tokens are documented for Live only.
- Body: `systemInstruction` (`SUMMARY_INSTRUCTION`), one `user` content with the record, and `generationConfig:{maxOutputTokens, thinkingConfig:{thinkingLevel:"minimal"}}`.
- The record is `renderRecord` of the session log (`src/carryContext.js`): user and model speech, tool calls (name and arguments cut), tool results as `Result of <name>: ok` or `failed (<code>)`, and conductor updates as `Update from conductor "<title>" (session <id>)` plus the ask kind. Conductor-written update bodies and tool-result payloads are never in it.
- Timeout `SUMMARY_TIMEOUT_MS` (`createGemini`'s `summaryTimeoutMs`). The result is the joined `candidates[0].content.parts[].text`, trimmed.
- Failures are `NO_API_KEY`, or `GEMINI_ERROR` for a transport error, a non-2xx status (`Gemini summary failed (<status>): <upstream message>`), a timeout or empty text, scrubbed of the key like a mint error.
- The key's Google Cloud project is the same as the mints'; rate limits are per project.

### Live socket

The backend's Live client (`createLiveSession` in `src/liveSession.js`, run by the [live hub](#live-endpoint-apilive)) connects to `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained?access_token=<urlencoded token>`, sends `{"setup":{}}`, and is live on `{"setupComplete":{}}`. Without `setupComplete` within 15 s (`setupTimeoutMs`), the client closes the socket and treats the attempt as failed. Server frames may be text or binary JSON, and empty `{}` frames are ignored. The page never opens this socket.

**Client → Gemini:**

| message | when |
|---|---|
| `{"realtimeInput":{"audio":{"data":"<b64>","mimeType":"audio/pcm;rate=16000"}}}` | the controlling device's binary frames (16-bit LE mono) while the mic is not paused. Frames received while the session is reconnecting or dormant are buffered (up to `MAX_PENDING_AUDIO_MS` of audio and `MAX_PENDING_AUDIO_FRAMES` frames, `src/liveSession.js`; the newest beyond either are dropped) and sent in order once a socket is ready, before any text |
| `{"realtimeInput":{"audioStreamEnd":true}}` | `pauseMic()` while live, once per pause; once more after a buffered replay when the mic was paused meanwhile |
| `{"realtimeInput":{"text":"CONDUCTOR UPDATE from \"<title>\" (session <id>):\n<text>[\n<footer>]"}}` | announcements; does not interrupt current speech. `<footer>` is the `AWAITING ANSWER` / `AWAITING PLAN APPROVAL` line, naming the tool and `session <id>`, when `ask` is set; when `truncated` and `messageKeys` are set (pending ask or not) a last line names `read_conductor_messages`, the session and each key, to read the update whole. Each key stays on that line. Line breaks (`\n`, `\r`, `\v`, `\f`, U+001C–U+001E, U+0085, U+2028, U+2029) in `<title>`, `<id>` and a plan path in the footer become spaces, and `"` in `<title>` becomes `'`. A `<text>` line that reads as `CONDUCTOR UPDATE` or `AWAITING ` gets a leading `> `: invisible characters (`\p{Cf}`, default-ignorable code points) and combining marks (after NFKD) are dropped, any Unicode space counts as a space, case is ignored, and `AWAITING` must end at a word boundary, when deciding; the same breaks split `<text>` into lines. Look-alike letters and markdown-decorated markers are not caught (accepted residual risk). The transcript shows the title and text unchanged |
| `{"realtimeInput":{"text":"<SESSION_START_NOTICE>"}}` | the start cue (`src/announceText.js`; starts with `code-live notice:`): once per hub session, on its first `live` while a device controls it, skipped when conductor updates are queued at that moment (they are spoken instead); never on a resume, a fresh-session fallback, a takeover or a device joining |
| `{"toolResponse":{"functionResponses":[{"id","name","response":<tool result>}]}}` | after each tool call, unless cancelled; no `scheduling` field |

**Gemini → client:**

| message | handling |
|---|---|
| `serverContent.modelTurn.parts[].inlineData` (`audio/pcm;rate=24000`) | a binary frame to the controlling device |
| `serverContent.inputTranscription.text` / `outputTranscription.text` | `transcript` frames to every device |
| `serverContent.interrupted` | an `interrupted` frame to every device; the controller flushes its playback |
| `serverContent.turnComplete` (+ `interactionStatus`) | a `turn_complete` frame, unless `interactionStatus` is `IN_PROGRESS` |
| `toolCall.functionCalls[{id,name,args}]` | the tool runs in-process (`callTool` in `src/tools.js`), then `toolResponse` |
| `toolCallCancellation.ids` | responses for those ids are dropped |
| `sessionResumptionUpdate{newHandle,resumable}` | handle kept when `resumable` and non-empty |
| `goAway` | not idle: resume with a new token and the handle, new socket (old one closed with 1000). Idle: logged only; the close that follows leaves the session dormant |

### Resume and fresh session

- **Idle.** A close of the Gemini socket is idle when no tool call is in flight and nothing was exchanged for `IDLE_AFTER_MS` (`src/liveSession.js`). Activity is audio, text or a `toolResponse` sent, or `serverContent` or a `toolCall` received; `audioStreamEnd` is not. A streaming, unmuted mic never goes idle.
- **Close handling.** With no resumption handle: `failed`. Idle: the session goes `dormant` (no socket, handle kept, nothing minted); devices still see `phase:"live"`. Otherwise: resume at once.
- **Wake events** leave `dormant` by resuming on the kept handle (devices see `reconnecting`, then `live`): unmute (including a takeover that resumes the mic), mic audio from the controller, and a conductor update, or queued updates at a takeover, for a session a device controls (muted or not). An update with no controller, and a reclaim with `keepPause:true` and nothing queued, do not wake it.
- **Resume retries.** Transient failures retry with doubling delays, up to `maxResumeFailures`. A resume handshake closed with `1008` and a reason matching `session not found or expired` or `requested entity was not found` (case-insensitive) is a rejected handle: it is never retried. `1008 invalid token` and `1011` are transient.
- **Fresh session.** After a rejected handle the backend drops it, cancels the in-flight tool calls (their late results are not sent), builds the carried context (`carryContext` in the hub: the [summary](#summary-call), else the newest whole lines of the record within `MAX_CARRIED_CONTEXT_CHARS` (the omission prefix included), else nothing when there is none) and makes one attempt to open a session without a handle, with the context in `systemInstruction`. Success is announced to devices as a `log` `{kind:"status"}` line with a `memory` field (see [Live endpoint](#live-endpoint-apilive)). Failure ends the session `failed` with `detail` `The Gemini session expired and a new one could not be opened: <message>`.


## Live endpoint: `/api/live`

One WebSocket for every device: each code-live page (any tab, any device) and any non-browser client (a watch, a phone, a CLI). The backend holds at most one Gemini Live session and mirrors it to every connected device. One device at a time is the **controller**: only it sends mic audio, receives model audio, pauses the mic and may stop the session. Every other device is a **viewer**: it sees the state, the transcript, tool calls and conductor updates. Handled by `src/liveUpgrade.js` (gate, keepalive, backpressure), `src/liveHub.js` (session, roles, fan-out) and `src/liveProtocol.js` (constants and parsers).

**URL:** `api/live` under the page's base, e.g. `wss://<cc host>/plugins/code-live/api/live`; standalone `ws://127.0.0.1:<PORT>/api/live`. Through a Tailscale Funnel and code-hub, add `Authorization: Basic …` on the upgrade.

**Handshake (`parseLiveRequest`):**

| check | refusal |
|---|---|
| the request target is origin-form: it starts with a single `/`, holds no backslash, parses, and names no host (so no `//host/…`, `http://host/…`, `/\host/…`, or a `/<tab>/host/…` the URL parser reads as `//host/…`) | `400` |
| the path is `LIVE_PATH` | `404` (any other path, `/api/voice` included) |
| `Origin` (`originAllowed`): absent, or an exactly serialized `http(s)` origin whose host:port equals `Host` read under that scheme (the rule of code-conductor's upgrade guard) | `403` |
| `client` query (optional, a label for log lines): at most one, matching `CLIENT_LABEL_RE` | `400` |
| the hub holds fewer than `MAX_DEVICES` devices | accepted, then closed `1013` `TOO_MANY_DEVICES` |

The `client` label carries no authority. No subprotocol, no compression (a `permessage-deflate` offer is declined). Frames over `MAX_AUDIO_FRAME_BYTES`, text or binary, close `1009`. The server pings every `PING_INTERVAL_MS`; a peer that misses a pong is terminated.

**On connect** the device gets, in order: `hello`, its `state`, and a `catchup` when a session exists.

**Client → server (text, JSON; `CLIENT_FRAME_TYPES`):**

| frame | who | effect |
|---|---|---|
| `{"type":"start","model":"<id>"}` | any device, no session running | starts a session with this device as controller; `model` is an id from `GET api/models` |
| `{"type":"takeover","sessionId":"<id>","epoch":<n>[,"keepPause":<bool>]}` | a viewer | compare-and-set: accepted only when `sessionId` and `epoch` equal the current session's; the device becomes controller and the epoch goes up by one. An accepted takeover resumes a paused mic unless `keepPause` is `true`, which leaves the pause as it is; `keepPause` is optional (default `false`) and is what a reclaim sends. Sent by the current controller it changes nothing and resends its `state` |
| `{"type":"stop"}` | the controller | ends the session at once (`ended` `stopped`) |
| `{"type":"mic","paused":<bool>}` | the controller | pauses or resumes the mic; a pause sends Gemini `audioStreamEnd` once |

A frame that does not parse, lacks a field its type needs, has a field of the wrong type (e.g. a non-boolean `keepPause`), or has an unknown `type` gets `error` `BAD_FRAME`; extra fields are ignored.

**Client → server (binary):** PCM16 little-endian mono at `INPUT_RATE` (16 000 Hz), an even length of 2 … `MAX_AUDIO_FRAME_BYTES`; 100 ms = 3200 bytes recommended.
- From a viewer: ignored (a frame in flight across a takeover is normal).
- Empty or odd-length from the controller: close `1007`.
- While the phase is `starting`: discarded. While `reconnecting`, or while a `live` session is dormant: accepted (same rate limit) and buffered by the backend up to `MAX_PENDING_AUDIO_MS` of audio and `MAX_PENDING_AUDIO_FRAMES` frames (`src/liveSession.js`; the newest beyond either are dropped), then sent once Gemini is ready; a client that stops sending during `reconnecting` loses only the audio it did not send.
- Held to real time: `AUDIO_BYTES_PER_SEC` with a burst of `AUDIO_BURST_BYTES` (`src/liveHub.js`); a frame over the allowance is dropped without a reply. The allowance is refilled to the burst when a device becomes controller.
- When the Gemini socket holds more than `MAX_UPSTREAM_BUFFERED_BYTES` unsent, the controller is closed `4509`.

**Server → client (text, JSON):**

| frame | to | when / meaning |
|---|---|---|
| `{"type":"hello","inputRate":16000,"outputRate":24000}` | the device | first frame after the upgrade (`INPUT_RATE`, `OUTPUT_RATE`) |
| `{"type":"state","role":"controller"\|"viewer","session":<session>\|null}` | each device, its own role | on connect and on every change of phase, controller, epoch or pause, and after a session ends (`session:null`) |
| `{"type":"catchup","sessionId","entries":[…],"dropped":<n>}` | the device | on connect while a session exists: the session's history, oldest first (see below) |
| `{"type":"transcript","role":"user"\|"model","text"}` | every device | a live transcription chunk; see [Captions](#captions) |
| `{"type":"turn_complete"}` | every device | the model turn ended; not sent for `interactionStatus: IN_PROGRESS` |
| `{"type":"interrupted"}` | every device | the user barged in; the controller drops all queued and playing audio |
| `{"type":"speaking"}` | the controller | before the first audio frame of a model turn |
| `{"type":"tool","phase":"call","id","name","args"}` | every device | a [tool](#tools) call |
| `{"type":"tool","phase":"result","id","name","result"}` | every device | its [result](#tool-results) |
| `{"type":"tool","phase":"cancelled","ids":[…]}` | every device | Gemini cancelled those calls |
| `{"type":"announce","id",…}` | every device | a conductor update, the SSE `announce` payload with the same `id`; sent whether or not a session exists. It closes the open caption, as its catch-up entry does, whether or not the page shows this copy |
| `{"type":"log","entry":{"kind":"status"\|"error","text"[,"memory"]}}` | every device | a hub status line, kept in the session's history; `memory` is present only on the fresh-session line (see the Rejected handle rule below) |
| `{"type":"ended","sessionId","reason"[,"code"][,"detail"]}` | every device | the session ended; `reason` is one of `END_REASONS`. `failed` carries `detail` (the Live client's error text, or the mint error with the key scrubbed) and, for a mint failure, `code` `NO_API_KEY` or `GEMINI_ERROR`. Followed by `state` with `session:null` |
| `{"type":"error","code","message"[,…]}` | the sender | a refused client frame; see below. Never followed by a close |

`<session>` is `{id, model, phase, hasController, epoch, micPaused, startedAt, graceRemainingMs}`: `phase` is `starting`, `live` or `reconnecting`; `id` is random per session; `epoch` starts at 1 and goes up on every takeover and every controller loss; `startedAt` is ms since the epoch; `graceRemainingMs` is the time left before a controller-less session ends, else `null`.

**Server → client (binary):** model audio, to the controller only: PCM16 LE mono at `OUTPUT_RATE` (24 000 Hz), one frame per Gemini audio part, in play order, possibly faster than real time.

**Error codes (`ERROR_CODES`):**

| code | when | extra fields |
|---|---|---|
| `SESSION_RUNNING` | `start` while a session exists | `sessionId`, `epoch` (what a takeover confirmation names) |
| `STALE_TAKEOVER` | `takeover` whose `sessionId` or `epoch` is not the current one; the device's `state` follows | |
| `NO_SESSION` | `takeover` with no session | |
| `NOT_CONTROLLER` | `stop` or `mic` from a device that is not the controller | |
| `UNKNOWN_MODEL` | `start` with a model that is not pinned | |
| `RATE_LIMITED` | `start` beyond `MAX_STARTS` per `START_WINDOW_MS` (counted per backend process, whatever the device) | `retryAfterMs` |
| `BAD_FRAME` | an unparsable or invalid client text frame | |

**Catch-up entries** (`src/sessionLog.js`), in the order a live viewer renders them: `{kind:"user"|"model", text, open?}` (consecutive chunks of one role coalesced into one bubble; a chunk of the other role, any other entry, `turn_complete` or `interrupted` closes it; the bubble still open is the last entry and carries `open: true`, and the next live chunk of its role continues it), `{kind:"tool_call", id, name, args}`, `{kind:"tool_result", id, name, result}`, `{kind:"tool_cancelled", ids}`, `{kind:"announce", announce}` (the update with its `id`), `{kind:"status"|"error", text, memory?}` (`memory` is carried as it was sent live). The log keeps at most `MAX_LOG_ENTRIES` entries and `MAX_LOG_CHARS` of JSON; the oldest go first, counted in `dropped`.

**Close codes (`CLOSE`):**

| code | name | when | the client should |
|---|---|---|---|
| 1001 | `GOING_AWAY` | the backend stops (the session ends `shutdown`) | reconnect after a back-off; nothing survives a restart |
| 1007 | `INVALID_PAYLOAD` | an empty or odd-length audio frame from the controller | fix the client |
| 1009 | `TOO_BIG` | any frame over `MAX_AUDIO_FRAME_BYTES` | fix the client |
| 1013 | `TRY_AGAIN_LATER` | `TOO_MANY_DEVICES`: `MAX_DEVICES` already connected | retry later |
| 4508 | `SLOW_CONSUMER` | more than `MAX_BUFFERED_BYTES` (`src/liveUpgrade.js`) unsent to the device | reconnect; the close frame is best-effort |
| 4509 | `UPSTREAM_STALLED` | the Gemini socket holds more than `MAX_UPSTREAM_BUFFERED_BYTES` of the controller's audio | reconnect and take back |

`NORMAL` (1000) and `INTERNAL` (1011) are standard codes the server does not send unprompted.

**Session rules:**

- **One session.** `start` while one exists is refused `SESSION_RUNNING`; the device offers a takeover instead.
- **Takeover by compare-and-set.** A device confirms against the `sessionId` and `epoch` of the latest `state` it saw. Of two takeovers confirmed against one epoch, the first wins and bumps the epoch; the second gets `STALE_TAKEOVER` and the new `state`. A takeover never grabs a session other than the one confirmed. An accepted takeover keeps the Gemini connection (no new mint), resumes a paused mic (unless `keepPause:true`), sends every device its new `state` (the previous controller turns `viewer` before any further model audio), logs `Control moved to another device.` (or `A device took control.` when there was none), and speaks queued conductor updates.
- **Controller loss and grace.** When the controller's socket closes, whatever the code (`4508`, `4509` included), the session loses its controller, the epoch goes up, and a timer of `CONTROLLER_GRACE_MS` (`src/liveHub.js`) starts; devices see `hasController:false` with `graceRemainingMs` and a status line. Only an accepted takeover cancels it; when it fires with no controller, the session ends `grace_expired`. Model audio meanwhile is dropped.
- **Reclaim.** A client whose socket dropped while it controlled a session may send `takeover` without asking the user, but only where the epoch shows that it displaces no other device.
  - **Base epoch.** The session `id` and `epoch` of the latest `state` when the socket dropped as controller, or those the client's last reclaim `takeover` named.
  - **Evidence.** The epoch moves only when the backend loses a controller (+1, no controller) or accepts a `takeover` (+1, a controller), so the steps since the base say who had control.
  - **When judged.** On a socket's first `state`, and on the `state` that follows a `STALE_TAKEOVER` to a reclaim. Never on other states. Each judgement sends one `takeover` or gives up the reclaim.

  | `state.epoch` − base | `hasController` | Meaning | Client |
  |---|---|---|---|
  | 0 | any | control unchanged; a counted controller is the client's own old socket | takes |
  | 1 | `false` | the old socket's own loss | takes |
  | 2, with the reclaim `takeover` that named the base unanswered | `false` | that reclaim was accepted and then lost, or another device came and left | takes (nobody is displaced) |
  | anything else, or another session `id` | | another device had control | views, gives up the reclaim |

  - **Limitation.** If a reclaim was accepted, its answer was lost in a second drop, and the backend still counts that lost socket, the next `state` is one step on with a controller. That controller could be another device, so the client views. Once the backend has dropped the socket, the unanswered-`takeover` row applies and the client takes.
  - **Stop.** A client that sent `stop` and saw no `state` answer it before the drop must not reclaim in order to carry on. It either leaves the session to the grace period, as the code-live page does, or takes over only to send `stop` again.
  - **Pause.** The reclaim carries `keepPause:true`, so a mic paused before the drop stays paused: the hub never lifts the pause, so no audio reaches Gemini and no device sees `micPaused:false`. A client that reclaims without the flag gets the mic resumed like any takeover.
- **Explicit ends** are immediate, whatever the grace: `stop` (`stopped`), Gemini failing or closing without a resumption handle, or failing to open the fresh session after a rejected handle (`failed`), and backend shutdown (`shutdown`). A Gemini resume (`goAway`) shows as `reconnecting` then `live` and keeps the session.
- **Rejected handle.** A resume handle Gemini rejects (expired, or not found) does not end the session: it keeps its `id`, controller, epoch and viewers, and the backend opens a fresh Gemini session. Every device gets a `log` `{kind:"status"}` line saying the model's memory was restored from a summary, restored from the most recent part of the conversation, or that it starts with no memory; it is kept in the catch-up log. The line carries `memory`: `"restored"` when the fresh session was seeded from prior context (the summary, or the newest part of the transcript), `"reset"` when nothing was carried. No other `log` line carries `memory`. Clients key on `memory`, never on `text`; the text is display copy and may change. A session whose Gemini socket closed while idle keeps `phase:"live"`; the first wake event shows `reconnecting`, then `live`.
- **Start cue.** On a new session's first `live`, Gemini speaks a short "listening" turn with no user input: the controller gets `speaking`, binary audio and `turn_complete`, every device gets the `model` `transcript`, and it is in the catch-up. Not on a resume, a fresh-session fallback, a takeover or a device joining, nor when no device controls the session at that moment, nor when conductor updates are already waiting (they are spoken instead).
- **Conductor updates** are spoken with `formatAnnouncement` (`src/announceText.js`; text as in [Live socket](#live-socket)) at once when a device controls a `live` session. Otherwise they are queued, at most `MAX_QUEUED_ANNOUNCEMENTS` newest; when a controller is back on a `live` session, `DROPPED_MARKER(n)` goes first if older ones were dropped (it starts with `code-live notice:`, so it cannot pose as a conductor), then the queue in order. Every device is sent every update whether or not it is spoken.
- **What a device reaches:** any device on the endpoint can take control and so drive the same Gemini session, which can call every [tool](#tools), approval included. The gates are the front door (code-conductor's auth, or Basic Auth through the Funnel) and the `Origin` rule.
- **Never logged:** the request URL and query (except a `client` label that passed `CLIENT_LABEL_RE`), headers, transcripts, summaries, tool arguments and results, the content of any frame, the key, tokens, and raw resume handles (a handle appears only as the first 8 hex characters of its SHA-256). Every hub line is prefixed `code-live: <ISO time>`.

### Captions

- **Chunks are increments.** `text` is a non-empty string exactly as Gemini sent it (no trimming: a chunk may start with a space). Append it to the open caption when that caption is of the chunk's `role`; otherwise it opens a new caption.
- **One open caption at a time.** A chunk of the other `role`, a `tool`, `log` or `announce` frame, `turn_complete` or `interrupted` closes it; a `state` frame (a Gemini resume included) does not. Gemini does not order the user's transcription against the model's output, so `user` chunks can arrive after the reply's `speaking`, audio or `model` chunks, and an interleaving splits a caption in two.
- **No chunk is marked final.** A caption stays open until one of the frames above closes it. The catch-up log follows the same rule, so a device that joins mid-caption gets it as an `open: true` entry and continues it with the next live chunk.
- **Everything Gemini says aloud is captioned**, the spoken conductor updates (and the drop note) included.
- **Best effort.** A spoken turn may have no transcript, or one that differs from the audio.
