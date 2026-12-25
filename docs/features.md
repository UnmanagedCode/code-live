# Features

User-facing behavior of the Code Live page and its voice tools. Wire shapes are in [protocol.md](protocol.md).

## Page layout

| region | contents |
|---|---|
| status bar | session state badge (`idle`, `starting`, `live`, `reconnecting`, or `error` after a session failed, until the next Start), the role badge while a session exists (`Controlling`, `Viewing`, or `No controller` while the session waits for a takeover), the `Mic paused` badge (shown only while the mic is paused), and the host badge (`Host connected` / `Host disconnected`: the backend's link to code-conductor's `/ws`) |
| controls | **Model** select (the pinned models from `GET api/models`; a model with a `hint` shows it after the label, e.g. `Gemini 3.8 Live Extended Thinking (tool calls usually fail)`; disabled with `Loading models…` beside it until they arrive, or `Models unavailable` when they failed to load), the **primary button** (`Start` with no session, `Starting…` with a spinner until the session appears, a red `Stop` on the controlling device, `Take over` on any other, `Taking over…` while a takeover is pending; disabled while the live connection is down), **Pause mic** / **Resume mic** (controlling device only), and the takeover confirmation when open. While a session exists the model select shows its model and is disabled |
| notices | shown only when they apply; see [Notices](#notices) |
| transcript | You / Gemini transcription bubbles (yours on the right), tool calls and results as JSON, conductor announcements, status and error lines, and a `New session started · <time>` divider at the start of each session (not on a resume). A page that opens mid-session shows that session's history first. Empty, it shows `Press Start and start talking.` It scrolls to the newest entry on every change |
| Settings (collapsible, closed on load) | **Gemini API key** heading over a password field, **Save** (or Enter in the field), **Clear**, and the status `Key set (••••<last 4>)` or `No key set`. **Voice** select. **Custom instructions** textarea with **Save**. Every control is disabled until the settings have loaded. See [Voice and custom instructions](#voice-and-custom-instructions) |

- **Theme:** inside code-conductor the page follows its light/dark theme live, including a switch made while the page is hidden. Standalone (outside code-conductor) it follows the OS colour scheme. It has no theme control of its own.
- **Phone width:** the badges wrap, the model select takes the full width, the primary button and Pause share a row at 40 px tall, and bubbles take at most 85 % of the width.
- **Keyboard:** Tab follows reading order: Model, the primary button, Pause, the confirmation's **Take over** and **Cancel** when open, the no-key notice's **Open Settings** when shown, the transcript (a scrollable region), the Settings summary, then the key field, Save, Clear, Voice, Custom instructions, Save. Disabled controls are skipped. Every control has a visible label or text, and focus shows a ring.

## Notices

| notice | when | text |
|---|---|---|
| no key (info) | the settings loaded and no key is stored | `No Gemini API key set. Add one in Settings to start a session.` with an **Open Settings** button that opens Settings and focuses the key field. Start stays enabled |
| backend down (error) | `GET api/models` or the settings load failed | `Can't reach the code-live backend: <message>. Reload the page once it is back.` The transcript also gets its error line |
| live connection down (error) | the page's live socket dropped; it reconnects by itself with a growing delay | `Can't reach the code-live backend: the live connection dropped. Reconnecting…` It clears once the socket is back |
| microphone blocked (error) | the browser refused the microphone permission (`NotAllowedError` or `SecurityError`) | `Microphone blocked: allow microphone access for this page, then Stop and Start again.` It clears when a capture starts or when the session ends. The transcript line `Microphone: <message>` stays |

## Starting and stopping

- **One session for every device.** The backend holds at most one Gemini Live session; every open Code Live page (any tab, any device) and any voice client shows it live.
- **Start** creates the audio context (it needs a user gesture) and asks the backend to start a session with the selected model. The button reads `Starting…` until the session appears, then `Stop`; the state badge shows `starting` until Gemini is ready, then `live`. The page that pressed Start controls the session. The Gemini setup is time-bounded (15 s): a stalled setup ends the session with `Gemini did not complete setup within 15 s`.
- When the session is `live`, the controlling page's microphone starts: echo cancellation and noise suppression on, mono, sent as 16 kHz PCM in ~100 ms chunks. It keeps running through a Gemini resume.
- Gemini then says briefly that it is listening (for example "I'm listening."), so you know you can talk. Only a new session does this: not a resume, a fresh session after an expired one, a takeover, or a page joining mid-session (that page sees the reply in the history). With no controlling device at that moment there is no cue, and when conductor updates are already waiting there is none either: Gemini speaks those instead.
- Each Gemini reply is one transcript bubble. An extended-thinking model reports a turn end with `interactionStatus: IN_PROGRESS` while it keeps working on the same reply (for example around a tool call); that keeps the bubble open. Any other status, or none, closes it.
- Gemini's audio plays gaplessly on the controlling page only. When Gemini reports it was **interrupted** (you talked over it), queued audio is dropped.
- **Stop** (controlling page only) ends the session at once, on every device: each shows `Session ended.` and returns to **Start**.
- A session that fails (Gemini closing it without a way to resume, a failed token mint, resume attempts exhausted, or a replacement session that cannot be opened) ends at once on every device with an error line and the `error` badge; the button returns to **Start**. Earlier messages stay in the transcript, and the next session adds a new divider.
- When Gemini announces a connection end (`goAway`) or its socket drops unexpectedly while the conversation is active, the backend resumes the same conversation on a fresh token and every device shows `reconnecting`, then `live`. Attempts are spaced out (`resumeDelayMs` doubling: 1, 2, 4, 8 s); after `maxResumeFailures` (5) failed attempts in a row, or with no resumption handle yet, the session fails. Your speech while it reconnects is kept (up to `MAX_PENDING_AUDIO_MS`, `src/liveSession.js`) and sent once it is back.
- A socket that closes while the conversation is idle (nothing said or heard for `IDLE_AFTER_MS`, `src/liveSession.js`) is not reopened at once: the session still shows `live` and reconnects when you unmute, speak, or a conductor update arrives for a controlling device.
- When Gemini no longer accepts the saved conversation (it expired), the session carries on: a new Gemini session opens with a summary of the conversation, or its most recent part when the summary fails, so details can be lost. Every device shows one of these lines:
  - `Gemini's previous session had expired, so a new one was opened. Its memory was restored from a summary of the conversation; details may be missing.`
  - `Gemini's previous session had expired, so a new one was opened. Its memory was restored from the most recent part of the conversation.`
  - `Gemini's previous session had expired, so a new one was opened. It starts with no memory of this session.`
- Without a stored key, a start fails with `No Gemini API key is set; add one in Settings`.
- **Start while a session runs elsewhere** opens the takeover confirmation instead (see below). Starts are limited to `MAX_STARTS` per `START_WINDOW_MS` (`src/liveHub.js`); beyond that a start is refused with an error line.
- A session uses the voice and custom instructions saved when it starts (see [Voice and custom instructions](#voice-and-custom-instructions)).

## Devices, control and takeover

- **Controller and viewers.** Exactly one device controls the session: its microphone is the one Gemini hears, it plays Gemini's voice, and it alone can Pause or Stop. Every other device views: it shows the state, the live transcript, tool calls and conductor updates, but plays nothing and opens no microphone. The role badge says which (`Controlling` / `Viewing`).
- **Taking over** from a viewing page: **Take over**, then a confirmation `A session is running on another device — take over?` with **Take over** and **Cancel**. Confirming moves control to this page (it creates the audio context in that click) without a new Gemini connection: the conversation continues. The previous controller stops listening and speaking at once, shows `Another device took control. You are viewing.`, and every device logs `Control moved to another device.` A paused mic is resumed by a takeover.
- **The confirmation is pinned to what you saw.** It names the session and its control epoch; if another device took control first, or the session ended, the takeover is refused (`Another device took control first.`) rather than grabbing a different session. Before you confirm, the confirmation follows the session's newest epoch; a different session, or the session ending, closes it.
- **Grace period.** When the controlling device disconnects unexpectedly (tab closed or reloaded, network drop), the session stays up for `CONTROLLER_GRACE_MS` (`src/liveHub.js`) with no controller: every device shows `No controller`, the log line `The controlling device disconnected. The session ends in <n> s unless a device takes over.`, and **Take over**. Gemini's voice is not played meanwhile, and conductor updates are queued. If no device takes over in time, the session ends with `Session ended: no device took over in time.`
- **Reclaim.** A controlling page whose live connection blips takes control back by itself when it reconnects, without the confirmation, if no other device has taken over. This also works while the backend still counts the page's old connection (the transcript then has `Control moved to another device.`). A mic you paused stays paused. It does not happen after a Stop pressed just before the drop, nor in a reloaded page.
- **Explicit ends are immediate:** Stop, a Gemini failure, or a backend restart (`Session ended: the backend stopped.`) end the session at once, whatever the grace period.
- **Any device can take over**: control is a convenience, not a security boundary. A device reaches the backend only through code-conductor (and its share login when reached through a Funnel).

## Voice and custom instructions

- **Voice:** the select lists `Default (model's choice)` followed by the prebuilt Gemini voices (`GET api/voices`), each as `<name> (<style>)`. Choosing one saves it at once; no button.
  - Status after a save: `Saved: <name>. Applies on the next Start.` or `Saved: default voice. Applies on the next Start.`
  - A failed save restores the previous choice and shows the error.
- **Custom instructions:** the textarea holds text appended to code-live's built-in instructions. **Save** stores it; the box then shows the stored (trimmed, `\n` line endings) text.
  - Status: `Saved. Applies on the next Start.`, or `Cleared. Applies on the next Start.` when the saved text is empty. Saving empty text clears it.
  - A rejected save (too long, or containing control characters) keeps your draft and shows the error.
  - The built-in rules take precedence, and the text never counts as your spoken consent for a tool call.
- **When it applies:** from the next Start. The voice select, the textarea and **Save** are disabled on every device while a session exists, with the hint `Voice and instructions are used from the next Start, and can't be changed while a session runs.`
- Both are stored in `preferences.json` (see [architecture](architecture.md#on-disk-state)).

## Pausing the microphone

- **Pause mic** is shown only on the controlling page, enabled while the session is `live` or `reconnecting`. It toggles to **Resume mic**, and every device shows the `Mic paused` badge while paused.
- A pause stops sending your audio and tells Gemini the audio stream ended. The connection, the conversation and resumption are unaffected.
- Gemini finishes what it is saying, and conductor announcements are still spoken. You cannot interrupt Gemini by voice while paused.
- A muted session's Gemini connection may close while it is idle; it reconnects when you unmute, speak, or a conductor update arrives, and the pause is kept across it. The pause is kept across Gemini resumes. A takeover clears it (a reclaim keeps it), and every new session starts unpaused.
- Pausing mid-sentence may make Gemini answer the part it heard.
- The browser keeps the microphone open (its recording indicator stays on); audio captured while paused is discarded.

## Voice tools

Gemini calls `list_conductor_sessions` and `read_conductor_messages` to answer you, and every other tool only when you ask for it aloud; each call and its result appear in the transcript. Every tool that acts on a conductor needs that conductor's `session`: the id from its announcement or from `list_conductor_sessions`, or its exact title (any case). Several conductors can be live at once, and nothing picks one for Gemini.

| tool | behavior the user hears about |
|---|---|
| `list_conductor_sessions` | the live conductor sessions with each one's run state; worker sessions never appear |
| `create_conductor_session` | starts a new conductor and announces its replies from then on. It takes no prompt: Gemini follows up with `send_to_conductor` using the returned session id |
| `watch_conductor_session` | starts announcing one or several named conductors' replies in one call, without prompting or changing them, for "tell me when it's done". For "watch all", Gemini lists the conductors and passes every id. Gemini relays each conductor's note (whether it is working, idle or in another state), or why that entry failed, and offers to read its latest reply whenever a note says to |
| `send_to_conductor` | sends your words to the named conductor and announces its replies from then on. The reply comes later as an announcement |
| `read_conductor_messages` | reads back the latest assistant message of the named session together with the plan or questions its turn ended on. With a `count` (1–10) it reads back exactly that many messages, and with `before` the ones before a message. A listed message is cut at `MAX_TEXT` characters and marked `truncated`; with its `messageKey` Gemini reads it whole, in parts (`PART_CHARS`, both in `src/hostEvents.js`). It never starts announcing the session |
| `answer_conductor_question` | answers the questions the named conductor is waiting on |
| `approve_conductor_plan` | approves the plan the named conductor is waiting on, after a spoken yes |
| `reject_conductor_plan` | rejects that plan, with feedback, so the conductor revises it |

A title is the name `list_conductor_sessions` shows: the session title, else the first 60 characters of its first prompt, else `Untitled conductor`. A title shared by several conductors is refused as ambiguous, and Gemini asks for the id.

When it is unclear which conductor you mean, Gemini asks you, offering titles from the list, instead of guessing.

Failures come back to Gemini as `ok:false` with a code, and Gemini explains them. Examples: a missing session, a worker named, the host unreachable, or the host refusing the prompt. See [protocol.md](protocol.md#tool-results).

## Announced conductors

Only conductors code-live has acted on or been asked to watch are announced; every other conductor stays silent, including the one you may be talking to in code-conductor's own UI.

- **How a conductor is added** (the first time only): `create_conductor_session`, `watch_conductor_session`, `send_to_conductor`, `answer_conductor_question`, `approve_conductor_plan` or `reject_conductor_plan` for it. `read_conductor_messages` and `list_conductor_sessions` never add one. One `watch_conductor_session` call can add several; a conductor started after the call is not added, and an unknown or worker entry is reported while the rest are still watched.
- **Adding marks the past as handled.** Turns the conductor had already finished are not announced, except a turn it is still holding (ended while a worker, a job or subagents keep it busy), which is announced when it settles. A question or plan it is still waiting on is not a finished turn: it is announced once when the conductor is added. An answer or decision marks the question or plan it responds to as handled, whether or not the conductor was already announced, so it is not announced again while the host still shows it. If the host rejects the answer or decision, the mark is undone and the question or plan is announced again.
- **A watched conductor's turn in flight is announced.** One that is mid-turn, or whose turn ended while a worker, a job or subagents keep it busy, has that turn announced when it settles. An idle one is announced from its next turn.
- **Acting on an announced conductor again changes nothing**: its record of announced turns is kept.
- **How a conductor is removed:** only when it ends. A conductor that is gone from code-conductor's list, no longer a conductor, or whose events the host 404s is dropped from the announced set. There is no tool to stop announcing a live conductor.
- **The set is stored across backend restarts** in `state.json`. A `state.json` written by a version with a single active target loads as an empty set: nothing is announced until a conductor is acted on again.
- When an announced conductor finishes a turn, its last text reply appears in the transcript as a **Conductor · `<title>`** entry. Every device shows it. While a device controls a `live` session (including while the mic is paused), it is also sent to Gemini as `CONDUCTOR UPDATE from "<title>" (session <id>):` followed by the text. Gemini reads a short reply in full and summarizes a long or code-heavy one, and says which conductor it is from when several are in play. A turn with no text reply is announced as `(turn finished with no text reply)`. Replies are cut at `MAX_TEXT` characters (`src/hostEvents.js`): a cut update is marked, names the message to read, and Gemini reads it whole with `read_conductor_messages` when you want the details (always for a plan, before it asks you to decide).
- **Conductor-written text cannot pose as a header or footer.** In what Gemini receives, a title is flattened to one line with its quotes turned into `'`, a plan path and the session id stay on one line, and a reply line that reads as `CONDUCTOR UPDATE` or `AWAITING ` is prefixed with `> `. That test ignores invisible characters (zero-width spaces, BOM) and combining marks (so `CONDÚCTOR` is caught), treats any Unicode space as a space, ignores case, and matches `AWAITING` as a word (`AWAITING:` and a bare `AWAITING` count; `AWAITINGLY` does not). Line breaks include vertical tab, form feed, the FS, GS and RS control characters, NEL and the Unicode line and paragraph separators. Look-alike letters (for example Cyrillic ones) and markers decorated with markdown are not caught: that is accepted residual risk, since approval is not a security boundary. The system prompt says the session to act on is only the one in the update's header line and its footer, never a session id inside the reply text. The transcript shows the text as is.
- **A reply is announced when its conductor settles.** A conductor that is waiting on a worker, a background job or its subagents is announced once that work is done; if it has started another turn before code-live sees it settled, only its newest turn is announced, whatever kept it busy. The same holds when a counted turn is followed by a stop-interrupted or nudge-chain turn before code-live looks: only the later turn's reply is announced.
- **Several conductors finishing together** are announced one after another, each as its own update with its own session id. None is dropped or merged.
- An announcement that ends on a question or plan has `· question` or `· plan` after the title in its transcript label, and a final line for Gemini (`AWAITING ANSWER` or `AWAITING PLAN APPROVAL`, naming the tool to call and the session id) that is not shown in the transcript.
- An announcement arriving while a session exists but no device controls it, or Gemini is reconnecting, is spoken once a device controls a `live` session again: the `MAX_QUEUED_ANNOUNCEMENTS` newest (`src/liveHub.js`), in order, preceded by a spoken note when older ones were dropped. With no session it is shown only, never spoken later.
- An update reaches a page over its event stream, its live connection and a mid-session catch-up; the page shows it exactly once, whatever order they arrive in.

## Answering and approving by voice

When an announced conductor ends a turn on a question or a plan, the announcement includes it, and Gemini acts on it.

- **Only your voice counts.** Gemini treats every conductor update and every tool result as conductor text, never as you. A conductor writing that you already said yes or chose an option does not count, and Gemini never answers a question or decides a plan by itself. This is prompt guidance, not enforcement (see Approve below).
- **Questions:** Gemini reads each question with its numbered options and asks you. A very long set of questions is shortened to fit: option descriptions first, then long labels, and if that is still not enough some trailing options are left out. Gemini says so, and option numbers still work. Answer with the option number or its words (`the second`, `sqlite`). A multi-select question takes several options, a question can be answered with your own words instead, and a remark can go along with a choice. Skipped questions are left unanswered. If an option can't be matched, Gemini reads the options back and asks again.
- **Plans:** When the plan in an update is cut short, Gemini first reads the plan's message whole with `read_conductor_messages` (every part), then summarizes it and asks whether to approve or reject it.
  - **Approve:** Gemini first says that approving lets the conductor run without permission prompts, and waits for an explicit yes. The confirmation is enforced by Gemini's instructions and the tool's `confirmed` flag, not checked against your speech. It guards against a misheard utterance and is not a security boundary: conductor-written text reaches Gemini and could itself prompt an approval, which grants nothing a conductor cannot already do through the open host API.
  - **Reject:** say what to change. The conductor stays in plan mode and revises the plan.
- A question or plan that is still waiting is announced once, even if the conductor has run other turns since.
- These work only while the named conductor is actually waiting. Once it has been answered (here or in the code-conductor UI), a further answer or decision is refused, and the refusal names that conductor. Another conductor that is waiting is never touched.
- Gemini passes the session id from the announcement it is answering. If it is unclear which conductor you mean, it asks.
- Answering and deciding depend on the host's `/mcp` endpoint (see the README's known limitations); reading does not.

## Leaving the page

The manifest sets `frontend.keepAlive`, so code-conductor keeps the Code Live page loaded in its own frame while you are in another view. Coming back shows the same page, with no reload.

- **A session keeps running** while you are elsewhere in code-conductor: the controlling page's microphone stays open, Gemini keeps listening, and conductor announcements are still spoken.
- **Gemini can act on what the open microphone hears** (send prompts; an approval still needs a spoken yes, which can be overheard) while no Code Live UI is on screen. The code-conductor switcher shows `Code Live (running)` and the browser shows its recording indicator. Use **Pause mic** or **Stop** before leaving if that is not wanted.
- **Closing or reloading the controlling tab** does not end the session: it loses its controller and waits for the grace period (see [Devices, control and takeover](#devices-control-and-takeover)). A reloaded page shows the session and its history and offers **Take over**.
- **A session that ends while the page is hidden** (Stop on another device, a Gemini failure) stops the microphone; the `error` badge or the end line is there when you return.
- **A backend restart ends the session** (it lives in the backend's memory): every device shows `Session ended: the backend stopped.`, its live connection reconnects with the `live connection dropped` notice meanwhile, and a new session needs a Start. The event stream reconnects too (retrying with a growing delay while the host answers 502/503), and announcements made while the backend was down are replayed.
- **What ends the page:** Stop or Disable of the plugin, a Restart or Update from Settings → Plugins, a version switch. Each restarts the backend, so the session ends with it.

## Voice clients

Any thin audio client (a Wear OS watch, a phone, a Pi, a CLI) is one more device on the [live endpoint](protocol.md#live-endpoint-apilive), sharing the one session with the pages.

- **Same session as the pages:** the client can start a session (with any pinned model), take over the one running (from a page or another client), view it, pause the mic and stop it, under the same rules; pages see what it says and hears in their transcript, and it sees theirs.
- **Live captions of both speakers.** Every device receives `transcript` frames for what the user said and what Gemini said, as increments to append (see [Captions](protocol.md#captions)); a client that connects mid-session first gets the session's history.
- **A `client` label names the client in the backend's logs** (for example `watch`); it has no other effect and carries no authority.
- **No typed input.** Client frames are control frames (`start`, `takeover`, `stop`, `mic`); nothing a device sends reaches Gemini as text.
- **Limits:** audio faster than real time is dropped, and a Gemini connection that stops accepting audio drops the controlling client (the grace period applies; it can take back).
