// Conductor updates in the transcript. An update reaches the page over the SSE
// stream and, while the live channel is open, over the live socket too; each
// carries an `id`, so it is shown once whichever arrives first. The backend
// speaks it; the page only shows it.
export const SEEN_ANNOUNCE_IDS = 200;

function parse(ev) {
  try { return JSON.parse(ev.data); } catch { return undefined; }
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** @param {ReturnType<typeof import('./transcriptStore.js').createTranscriptStore>} transcript */
export function createAnnouncementLog(transcript) {
  const seen = new Set(); // the last SEEN_ANNOUNCE_IDS ids, oldest first

  function remember(id) {
    if (typeof id !== 'string' || seen.has(id)) return;
    seen.add(id);
    if (seen.size > SEEN_ANNOUNCE_IDS) seen.delete(seen.values().next().value);
  }

  function add(a) {
    transcript.add('conductor', a.text, { title: a.title, ...(a.ask?.kind ? { ask: a.ask.kind } : {}) });
  }

  return {
    // A live update: shown unless one with its id already was.
    show(a) {
      if (!isObject(a)) return;
      if (typeof a.id === 'string' && seen.has(a.id)) return;
      remember(a.id);
      add(a);
    },
    // An update in a catch-up, which rebuilds its session's section: always shown.
    replay(a) {
      if (!isObject(a)) return;
      remember(a.id);
      add(a);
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
