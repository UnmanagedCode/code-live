// Conductor updates in the transcript. An update reaches the page over the SSE
// stream, over the live socket and in a catch-up; each carries an `id`, and an
// id is shown only while the transcript does not already hold its entry. So it
// is shown exactly once in any order, including after a catch-up removed the
// copy shown before it. The backend speaks it; the page only shows it.
// SEEN_ANNOUNCE_IDS must exceed the catch-up log's entry bound (MAX_LOG_ENTRIES
// in src/sessionLog.js), so replaying a catch-up cannot forget an id it shows.
export const SEEN_ANNOUNCE_IDS = 1000;

function parse(ev) {
  try { return JSON.parse(ev.data); } catch { return undefined; }
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** @param {ReturnType<typeof import('./transcriptStore.js').createTranscriptStore>} transcript */
export function createAnnouncementLog(transcript) {
  /** @type {Map<string, number>} */
  const shown = new Map(); // id -> its transcript entry id, for the last SEEN_ANNOUNCE_IDS ids, oldest first

  function present(id) {
    const entryId = shown.get(id);
    return entryId !== undefined && transcript.getEntry(entryId) !== undefined;
  }

  return {
    // An update from any channel: shown unless the transcript already holds it.
    show(a) {
      if (!isObject(a)) return;
      const id = typeof a.id === 'string' ? a.id : null;
      if (id !== null && present(id)) return;
      const entryId = transcript.add('conductor', a.text, { title: a.title, ...(a.ask?.kind ? { ask: a.ask.kind } : {}) });
      if (id === null) return;
      shown.delete(id);
      shown.set(id, entryId);
      if (shown.size > SEEN_ANNOUNCE_IDS) shown.delete(shown.keys().next().value);
    },
  };
}

/**
 * @param {{
 *   eventSource: { addEventListener(type: string, fn: (ev: any) => void): void },
 *   announcements: ReturnType<typeof createAnnouncementLog>,
 *   hostIndicator: { set(connected: boolean): void },
 * }} deps
 */
export function installAnnouncements({ eventSource, announcements, hostIndicator }) {
  eventSource.addEventListener('announce', (ev) => announcements.show(parse(ev)));
  eventSource.addEventListener('host', (ev) => {
    const h = parse(ev);
    if (h) hostIndicator.set(!!h.connected);
  });
}
