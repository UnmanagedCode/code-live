// The catch-up log of one live session: what a device that connects mid-session
// is shown before the live events, in the order the page renders them live.
// Consecutive transcript chunks of one role are coalesced into one bubble; a
// chunk of the other role, any appended entry or closeBubbles() closes it. A
// snapshot marks the bubble still open `open: true`, so the page keeps it open
// for the next live chunk.
// Bounded by entry count and by JSON size: the oldest entries go first and are
// counted in `dropped`, so a catch-up frame stays well below the transport's
// slow-consumer bound.
export const MAX_LOG_ENTRIES = 500;
export const MAX_LOG_CHARS = 512 * 1024;

const ROLES = new Set(['user', 'model']);

export function createSessionLog({ maxEntries = MAX_LOG_ENTRIES, maxChars = MAX_LOG_CHARS } = {}) {
  const entries = []; // { entry, size }
  let open = null; // { rec, role } of the bubble still open
  let chars = 0;
  let dropped = 0;

  function evict() {
    while (entries.length > 0 && (entries.length > maxEntries || chars > maxChars)) {
      const rec = entries.shift();
      chars -= rec.size;
      dropped++;
      if (open?.rec === rec) open = null;
    }
  }

  // `role` opens a bubble with this entry, before evict() may drop it again.
  function push(entry, role = null) {
    const rec = { entry, size: JSON.stringify(entry).length };
    entries.push(rec);
    chars += rec.size;
    open = role ? { rec, role } : null;
    evict();
  }

  return {
    append(entry) { push(entry); },

    // Appends `text` to the open bubble when it is `role`'s, else opens one.
    chunk(role, text) {
      if (!ROLES.has(role)) return;
      if (open?.role === role) {
        const { rec } = open;
        rec.entry.text += text;
        // JSON escaping is per character, so the bubble grows by the chunk's escaped length.
        const grow = JSON.stringify(text).length - 2;
        rec.size += grow;
        chars += grow;
        evict();
        return;
      }
      push({ kind: role, text }, role);
    },

    closeBubbles() { open = null; },

    snapshot() {
      return { entries: entries.map((rec) => (rec === open?.rec ? { ...rec.entry, open: true } : { ...rec.entry })), dropped };
    },
  };
}
