// Live-socket frames → the transcript. Each session gets a `New session started
// · <time>` divider when the page first sees it; a catch-up replaces that
// session's section (divider and everything after it) with the history the
// backend kept; its bubbles are closed except one marked `open`, which the next
// live chunk continues. An update frame ends the bubble whether or not its
// update is shown again, as it does in the backend's log. Every relayed string
// reaches the transcript as data, rendered as text.

/** @param {unknown} v */
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

const ENDED = {
  stopped: 'Session ended.',
  grace_expired: 'Session ended: no device took over in time.',
  shutdown: 'Session ended: the backend stopped.',
};

/**
 * @param {{
 *   transcript: ReturnType<typeof import('./transcriptStore.js').createTranscriptStore>,
 *   announcements: ReturnType<typeof import('./announcements.js').createAnnouncementLog>,
 * }} deps
 */
export function createSessionView({ transcript, announcements }) {
  let sessionId = null; // the session whose section the transcript ends with
  let dividerId = null; // its divider's transcript id

  function divider(session) {
    sessionId = session.id;
    const at = Number.isFinite(session.startedAt) ? new Date(session.startedAt) : new Date();
    dividerId = transcript.divider(`New session started · ${at.toLocaleTimeString()}`);
  }

  // One tool frame or catch-up entry: `call`, `result` or `cancelled`.
  function tool(phase, t) {
    if (phase === 'call') transcript.add('tool_call', t.args, { name: String(t.name) });
    else if (phase === 'result') transcript.add('tool_result', t.result, { name: String(t.name) });
    else if (phase === 'cancelled' && Array.isArray(t.ids)) transcript.add('status', `Tool call cancelled (${t.ids.join(', ')})`);
  }

  function line(entry) {
    if (!isObject(entry) || typeof entry.text !== 'string') return;
    transcript.add(entry.kind === 'error' ? 'error' : 'status', entry.text);
  }

  return {
    /** A `state` frame's session: a session not seen before starts a new section. */
    state(session) {
      if (isObject(session) && typeof session.id === 'string' && session.id !== sessionId) divider(session);
    },

    /** A `catchup` frame: the session's history, replacing what this page shows of it. */
    catchup(frame, session) {
      if (!isObject(session) || frame.sessionId !== session.id || !Array.isArray(frame.entries)) return;
      if (frame.sessionId === sessionId && dividerId !== null) transcript.removeFrom(dividerId);
      divider(session);
      if (Number.isSafeInteger(frame.dropped) && frame.dropped > 0) transcript.add('status', `${frame.dropped} earlier entries of this session are not shown.`);
      for (const e of frame.entries) {
        if (!isObject(e)) continue;
        switch (e.kind) {
          case 'user':
          case 'model':
            if (typeof e.text !== 'string') break;
            transcript.appendStream(e.kind === 'user' ? 'you' : 'gemini', e.text);
            if (e.open !== true) transcript.endTurn();
            break;
          case 'tool_call': tool('call', e); break;
          case 'tool_result': tool('result', e); break;
          case 'tool_cancelled': tool('cancelled', e); break;
          case 'announce': transcript.endTurn(); announcements.show(e.announce); break;
          case 'status':
          case 'error': line(e); break;
        }
      }
    },

    /** Any other server frame. */
    handle(frame) {
      switch (frame.type) {
        case 'transcript':
          if (typeof frame.text === 'string') transcript.appendStream(frame.role === 'user' ? 'you' : 'gemini', frame.text);
          break;
        case 'turn_complete':
        case 'interrupted':
          transcript.endTurn();
          break;
        case 'tool': tool(frame.phase, frame); break;
        case 'log': line(frame.entry); break;
        case 'announce': {
          const { type: _type, ...a } = frame;
          transcript.endTurn();
          announcements.show(a);
          break;
        }
        case 'ended':
          if (frame.reason === 'failed') transcript.add('error', typeof frame.detail === 'string' ? frame.detail : 'The session failed.');
          else transcript.add('status', ENDED[frame.reason] ?? 'Session ended.');
          break;
      }
    },
  };
}
