// What the session controls and badges show. The backend's latest `state` (the
// session and this device's role) and the page's channel and pending request are
// the source of truth; these only map them to a view.

/**
 * @typedef {{ id: string, model: string, phase: 'starting' | 'live' | 'reconnecting', hasController: boolean,
 *   epoch: number, micPaused: boolean, startedAt: number, graceRemainingMs: number | null }} Session
 * @typedef {'connecting' | 'open' | 'down'} Channel
 * @typedef {'controller' | 'viewer'} Role
 * @typedef {null | 'start' | 'takeover'} Pending
 */

// Voice and instructions are composed into every token minted for a running
// session (the first one and each resume), so they are locked while any session exists.
/** @param {Session | null} session */
export const settingsLocked = (session) => session !== null;

/** @param {{ channel: Channel, session: Session | null, role: Role, pending: Pending }} s */
export function primaryButtonView({ channel, session, role, pending }) {
  const closed = channel !== 'open';
  if (!session) {
    const busy = pending === 'start';
    return { action: /** @type {const} */ ('start'), label: busy ? 'Starting…' : 'Start', disabled: closed || busy, busy, variant: /** @type {'default' | 'destructive'} */ ('default') };
  }
  if (role === 'controller') return { action: /** @type {const} */ ('stop'), label: 'Stop', disabled: closed, busy: false, variant: /** @type {'default' | 'destructive'} */ ('destructive') };
  const busy = pending === 'takeover';
  return { action: /** @type {const} */ ('takeover'), label: busy ? 'Taking over…' : 'Take over', disabled: closed || busy, busy, variant: /** @type {'default' | 'destructive'} */ ('default') };
}

// The Pause button exists for the controller only; Gemini takes a pause while live or reconnecting.
/** @param {{ session: Session | null, role: Role, micPaused: boolean }} s */
export function micButtonView({ session, role, micPaused }) {
  return {
    shown: session !== null && role === 'controller',
    label: micPaused ? 'Resume mic' : 'Pause mic',
    disabled: !session || (session.phase !== 'live' && session.phase !== 'reconnecting'),
    pressed: micPaused,
  };
}

// The state badge (`idle`, `starting`, `live`, `reconnecting`, `error`) and the role badge (null with no session).
/** @param {{ session: Session | null, role: Role, endedError: string | null }} s */
export function statusView({ session, role, endedError }) {
  if (!session) return { state: endedError ? 'error' : 'idle', role: null };
  let roleLabel = 'Viewing';
  if (role === 'controller') roleLabel = 'Controlling';
  else if (!session.hasController) roleLabel = 'No controller';
  return { state: session.phase, role: roleLabel };
}
