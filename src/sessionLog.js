// The catch-up log of one live session: what a device that connects mid-session
// is shown before the live events. Transcript chunks are coalesced into one
// bubble per role until closeBubbles(); every other entry is appended as is.
// Bounded by entry count and by JSON size: the oldest entries go first and are
// counted in `dropped`, so a catch-up frame stays well below the transport's
// slow-consumer bound.
export const MAX_LOG_ENTRIES = 500;
export const MAX_LOG_CHARS = 512 * 1024;

const ROLES = new Set(['user', 'model']);

export function createSessionLog({ maxEntries = MAX_LOG_ENTRIES, maxChars = MAX_LOG_CHARS } = {}) {
  const entries = []; // { entry, size }
  const open = { user: null, model: null }; // the record of each role's open bubble
  let chars = 0;
  let dropped = 0;

  function evict() {
    while (entries.length > 0 && (entries.length > maxEntries || chars > maxChars)) {
      const rec = entries.shift();
      chars -= rec.size;
      dropped++;
      for (const role of ROLES) if (open[role] === rec) open[role] = null;
    }
  }

  // `role` opens that role's bubble with this entry, before evict() may drop it again.
  function push(entry, role = null) {
    const rec = { entry, size: JSON.stringify(entry).length };
    entries.push(rec);
    chars += rec.size;
    if (role) open[role] = rec;
    evict();
  }

  return {
    append(entry) { push(entry); },

    // Appends `text` to `role`'s open bubble, opening one when there is none.
    chunk(role, text) {
      if (!ROLES.has(role)) return;
      const rec = open[role];
      if (rec) {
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

    closeBubbles() { open.user = null; open.model = null; },

    snapshot() {
      return { entries: entries.map(({ entry }) => ({ ...entry })), dropped };
    },
  };
}
