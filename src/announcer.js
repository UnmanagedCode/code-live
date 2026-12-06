// Detects finished turns on the announced conductors (the ones this backend
// has acted on or was asked to watch, see `watch`) and publishes them as SSE `announce` events.
// Idempotent by the turn_end's _seq together with the turn's last assistant
// msgId: every trigger (an instances hint after which a conductor has settled
// into a new counted turn end or shows a pending question or plan, a host /ws
// reconnect, backend startup) runs the same serialized reconcile over the REST
// events route, so a duplicate or missed hint never double-announces or drops a
// turn, and a host that replays
// its history under fresh _seq numbers stays silent. Each conductor keeps its
// own cursor; a conductor leaves the set only when a reconcile finds it gone
// from the host's list, no longer a conductor, or its events route 404ing.
//
// A pending question or plan is announced once, keyed by its tool_use id, even
// when later turns have already ended: the instance row says whether an ask is
// pending, and its content comes from the ask's own turn.
//
// The announced text is assembled from the REST events of the announced turn
// (src/eventMessages.js), reading further back when the turn started before the
// trailing page; a text over MAX_TEXT is cut and published with the messageKeys
// that read it whole.
import {
  askId, askTurnEnd, hasSeq, isConductor, isSettled, isTopLevel, lastAssistantMsgId, latestAskEvent, newestTurnEnd,
  renderPlan, renderQuestions, summarize, toolAsk, truncateBody, MAX_TEXT,
} from './hostEvents.js';
import { bondedSelection, messageBody, wholeMessages } from './eventMessages.js';
import { readBack } from './eventPages.js';

const NO_TEXT = '(turn finished with no text reply)';

const isTurnEnd = (ev) => ev.kind === 'turn_end' && isTopLevel(ev);

const logFailure = (e) => console.error('code-live: reconcile failed:', e?.message ?? e);

// Identifies one pending ask on a row, so an unchanged ask is probed once.
function askKey(row) {
  return toolAsk(row) ? `${row.awaitingUser}:${row.lastResponseAt ?? ''}` : null;
}

const FAILED = { ok: false, full: false };
const DONE = { ok: true, full: false };

export function createAnnouncer({ api, link, state, publish }) {
  let chain = Promise.resolve();
  let rowsQueued = false;
  // Per conductor, the ask state the last completed reconcile settled, so an
  // unchanged state is not probed again; `done` is false while the ask's turn
  // is still running.
  const probed = new Map();
  // Per conductor, the row's liveTurnEnds at the last full reconcile run for a
  // settled conductor, so a hint is a full reconcile only for a new turn end.
  const settledTurns = new Map();
  // Per conductor, the highest turn seq announced (a turn, or the turn an ask
  // ended) since its current baseline, so a lowered cursor never re-announces
  // what that window announced. A new baseline or a prune clears it.
  const announcedTurns = new Map();
  // Per conductor, the token of the baseline `addCursor` wrote last, in memory
  // only (never in state.json or an announcement): a lowering belongs to the
  // baseline its watch wrote, so a prune and re-add never lets it fire.
  const baselines = new Map();
  let baselineCount = 0;
  // Conductors whose row had no usable liveTurnEnds, logged once each.
  const uncounted = new Set();
  // Watches, prunes and reconciles for every conductor share one queue, so a
  // reconcile can never write its seq over a fresh baseline and turns that
  // finish together are announced one after the other.
  function serialize(fn) {
    const run = chain.then(fn);
    chain = run.catch(() => {});
    return run;
  }

  const watchedIds = () => Object.keys(state.get().watched);
  const cursorOf = (id) => {
    const { watched } = state.get();
    return Object.hasOwn(watched, id) ? watched[id] : null;
  };

  // Read-modify-write of one cursor; a conductor pruned meanwhile is not revived.
  async function patchCursor(id, patch) {
    const { watched } = state.get();
    if (!Object.hasOwn(watched, id)) return;
    await state.update({ watched: { ...watched, [id]: { ...watched[id], ...patch } } });
  }

  async function unwatch(id) {
    probed.delete(id);
    settledTurns.delete(id);
    announcedTurns.delete(id);
    baselines.delete(id);
    uncounted.delete(id);
    const { watched } = state.get();
    if (!Object.hasOwn(watched, id)) return;
    const { [id]: _gone, ...rest } = watched;
    await state.update({ watched: rest });
  }

  // The events of the turn that ended at `turnEnd`: after the previous turn_end,
  // before this one. When the trailing page does not reach that turn's start and
  // the host has older events, older pages are read until a turn_end shows.
  // `complete` is whether the window starts at the turn's start; it does not when
  // the page bound stopped the read first.
  async function turnEvents(id, data, turnEnd) {
    let events = Array.isArray(data?.events) ? data.events : [];
    let more = !!data?.hasMore;
    const reaches = (evs) => evs.some((ev) => isTurnEnd(ev) && ev._seq < turnEnd._seq);
    if (!reaches(events) && more) {
      const first = events.find(hasSeq);
      if (first) {
        const older = await readBack(api, id, { before: first._seq, enough: (evs) => evs.some(isTurnEnd) });
        events = older.events.concat(events);
        more = !older.complete;
      }
    }
    let start = -Infinity;
    for (const ev of events) if (isTurnEnd(ev) && ev._seq < turnEnd._seq && ev._seq > start) start = ev._seq;
    return { window: events.filter((ev) => hasSeq(ev) && ev._seq > start && ev._seq < turnEnd._seq), complete: start > -Infinity || !more };
  }

  // The text, ask and message keys of one announcement. `pending` is the
  // unannounced ask that ended this turn; its content is added from its own event
  // unless the turn's messages already carry it.
  function compose({ window, complete, pending }) {
    const { messages } = wholeMessages(window, complete);
    const selected = bondedSelection(messages);
    let text = selected.map(messageBody).filter(Boolean).join('\n');
    const add = (section) => { text = [text, section].filter(Boolean).join('\n'); };
    let ask = null;
    if (pending?.kind === 'question') {
      const carried = selected.findLast((m) => m.questions);
      if (!carried) add(renderQuestions(pending.ev.questions));
      ask = { kind: 'question', count: carried ? carried.questions.length : pending.ev.questions.length };
    } else if (pending) {
      const carried = selected.findLast((m) => m.hasPlan);
      if (!carried) add(renderPlan(pending.ev));
      const planPath = carried ? carried.planPath : pending.ev.planPath;
      ask = { kind: 'plan', planPath: typeof planPath === 'string' && planPath ? planPath : null };
    }
    return { text, ask, keys: selected.map((m) => m.key), windowCut: !complete };
  }

  function emit(id, row, turnEnd, { text, ask, keys, windowCut }) {
    announcedTurns.set(id, Math.max(announcedTurns.get(id) ?? -Infinity, turnEnd._seq));
    const fitted = text ? truncateBody(text, MAX_TEXT) : null;
    const cut = windowCut || (!!text && text.length > MAX_TEXT);
    publish('announce', {
      sessionId: id,
      title: summarize(row).title,
      text: fitted ? fitted.text : NO_TEXT,
      turnSeq: turnEnd._seq,
      isError: !!turnEnd.isError,
      ask: ask && ask.kind === 'question' && fitted?.cut ? { ...ask, truncated: true, ...(fitted.dropped ? { dropped: true } : {}) } : ask,
      ...(cut ? { truncated: true, messageKeys: keys } : {}),
    });
  }

  // `askOnly` announces only a pending ask (with its turn, when that is the
  // newest) and otherwise leaves the cursor untouched. `rows` is an instance
  // list the caller has just read; omitted, it is read here. `settledOnly`
  // (the instances hint) announces a turn only while the conductor is still
  // settled when the events have been read; otherwise the pass is ask-only.
  // Resolves `{ ok, full }`: ok when the pass completed (also when it pruned the
  // conductor), full when it was not ask-only (not given, nor downgraded because
  // the conductor was busy by the time the events were read). A failed host read
  // is not ok; a failed state write rejects.
  async function doReconcile(id, { askOnly: askOnlyGiven = false, settledOnly = false, rows } = {}) {
    let askOnly = askOnlyGiven;
    const st = cursorOf(id);
    if (!st) return DONE;
    let row;
    try {
      row = (rows ?? await api.listInstances()).find((i) => i.id === id);
    } catch (e) {
      console.error('code-live: reconcile failed:', e.message);
      return FAILED;
    }
    // Only a live conductor is ever announced; a persisted id that is gone or
    // names a worker is pruned.
    if (!isConductor(row)) { await unwatch(id); return DONE; }
    let data;
    try {
      data = await api.getEvents(id);
      // The list was read before the events, so the row can predate an ask the
      // events show. A full pass reads the row again, after the events: the host
      // sets the ask on the row before the turn ends.
      if (!askOnly) {
        const fresh = (await api.listInstances()).find((i) => i.id === id);
        if (!isConductor(fresh)) { await unwatch(id); return DONE; }
        row = fresh;
        if (settledOnly && !isSettled(row)) askOnly = true;
      }
    } catch (e) {
      if (e.code === 'SESSION_GONE') { await unwatch(id); return DONE; }
      console.error('code-live: reconcile failed:', e.message);
      return FAILED;
    }
    const events = Array.isArray(data?.events) ? data.events : [];
    // A ring that ends before the last handled turn was reset by the host
    // (rewind, prune, respawn) and is numbered afresh.
    const handled = typeof data?.lastSeq === 'number' && data.lastSeq < st.lastHandledTurnSeq ? -1 : st.lastHandledTurnSeq;
    const turnEnd = newestTurnEnd(events, handled);

    // The row says whether an ask is pending; the ask's own events say what it is.
    const kind = toolAsk(row);
    const askEv = kind ? latestAskEvent(events, kind) : null;
    const askEnd = askEv ? askTurnEnd(events, askEv) : null;
    const pending = askEv && askEnd && askId(askEv) !== st.lastHandledAskId ? { kind, ev: askEv, end: askEnd, id: askId(askEv) } : null;

    let msgId = null;
    let announceTurn = false;
    if (turnEnd) {
      msgId = lastAssistantMsgId(events, turnEnd._seq);
      if (msgId !== null && msgId === st.lastHandledMsgId) {
        // The turn already announced, replayed under a new _seq.
        await patchCursor(id, { lastHandledTurnSeq: turnEnd._seq });
      } else {
        announceTurn = !askOnly || (!!pending && pending.end._seq === turnEnd._seq);
      }
    }
    const combined = announceTurn && !!pending && pending.end._seq === turnEnd._seq;

    // An ask that an older turn ended (or a replayed one) is announced by itself,
    // before the later turn.
    if (pending && !combined) {
      const content = compose({ ...await turnEvents(id, data, pending.end), pending });
      await patchCursor(id, { lastHandledAskId: pending.id });
      emit(id, row, pending.end, content);
    }
    if (announceTurn) {
      const content = compose({ ...await turnEvents(id, data, turnEnd), pending: combined ? pending : null });
      await patchCursor(id, { lastHandledTurnSeq: turnEnd._seq, lastHandledMsgId: msgId, ...(combined ? { lastHandledAskId: pending.id } : {}) });
      emit(id, row, turnEnd, content);
    }
    // Settled unless the ask's own turn is still running.
    probed.set(id, { key: askKey(row), done: !kind || !askEv || !!askEnd });
    return { ok: true, full: !askOnly };
  }

  // Runs `fn` for each id; one conductor's failure does not starve the rest,
  // and the first is rethrown once all have run.
  async function eachWatched(ids, fn) {
    let failure;
    for (const id of ids) {
      try { await fn(id); } catch (e) { failure ??= e; }
    }
    if (failure) throw failure;
  }

  const eventsOf = async (id) => {
    const data = await api.getEvents(id);
    return Array.isArray(data?.events) ? data.events : [];
  };

  // The id of the newest ask of `kind` in the conductor's events, or null.
  async function currentAskId(id, kind) {
    const ev = latestAskEvent(await eventsOf(id), kind);
    return ev ? askId(ev) : null;
  }

  // Adds `id` to the announced set with every turn it has finished marked
  // handled. Events are read unless `seq` is known. With `ask` its current ask
  // of that kind is marked handled too; that mark is returned (null for none).
  async function addCursor(id, { seq, ask }) {
    let handled = seq;
    let msgId = null;
    let askHandled = null;
    if (handled === undefined || ask) {
      const events = await eventsOf(id);
      if (handled === undefined) {
        const newest = newestTurnEnd(events, -Infinity);
        handled = newest ? newest._seq : -1;
        if (newest) msgId = lastAssistantMsgId(events, newest._seq);
      }
      const askEv = ask ? latestAskEvent(events, ask) : null;
      if (askEv) askHandled = askId(askEv);
    }
    probed.delete(id);
    settledTurns.delete(id);
    announcedTurns.delete(id);
    baselines.set(id, ++baselineCount);
    const { watched } = state.get();
    await state.update({ watched: { ...watched, [id]: { lastHandledTurnSeq: handled, lastHandledMsgId: msgId, lastHandledAskId: askHandled } } });
    return askHandled;
  }

  const announcer = {
    // One conductor, or (without `id`) every announced one from a single starting list read (each full pass then reads the row again).
    reconcile: (id) => serialize(async () => {
      if (id !== undefined) { await doReconcile(id); return; }
      const ids = watchedIds();
      if (ids.length === 0) return;
      let rows;
      try {
        rows = await api.listInstances();
      } catch (e) {
        console.error('code-live: reconcile failed:', e.message);
        return;
      }
      await eachWatched(ids, (one) => doReconcile(one, { rows }));
    }),

    // For triggers that have nobody to hand a rejection to: a failure is
    // logged, never left unhandled.
    reconcileLogged({ rows = false, id } = {}) {
      return (rows ? announcer.reconcileRows() : announcer.reconcile(id)).catch(logFailure);
    },

    // Runs on the host's bare instances hint, from one starting list read (each
    // full pass reads the row again after its events). A conductor
    // that has settled with a liveTurnEnds it has not reconciled gets a full
    // reconcile (its turn, and any pending ask); any other conductor with a
    // pending question or plan gets an ask-only one, skipped once its ask state
    // has been settled by a completed reconcile. Coalesced: a queued run reads
    // the list fresh, so a hint is never lost. It also prunes a conductor that
    // has left the host's list.
    reconcileRows() {
      if (rowsQueued) return chain;
      rowsQueued = true;
      return serialize(async () => {
        rowsQueued = false;
        const ids = watchedIds();
        if (ids.length === 0) return;
        let rows;
        try {
          rows = await api.listInstances();
        } catch (e) {
          console.error('code-live: reconcile failed:', e.message);
          return;
        }
        await eachWatched(ids, async (id) => {
          if (!cursorOf(id)) return;
          const row = rows.find((i) => i.id === id);
          if (!isConductor(row)) { await unwatch(id); return; }
          if (isSettled(row)) {
            const counted = Number.isFinite(row.liveTurnEnds);
            if (!counted && !uncounted.has(id)) {
              uncounted.add(id);
              console.error(`code-live: conductor ${id} reports no liveTurnEnds; reconciling it on every instances hint`);
            }
            if (!counted || row.liveTurnEnds !== settledTurns.get(id)) {
              // The counter of the list this pass started from: a turn that ended
              // after it differs on the next hint. Only a completed full pass
              // records it; a pass downgraded to ask-only did not look at the turn.
              const done = await doReconcile(id, { rows, settledOnly: true });
              if (done.ok && done.full && counted && cursorOf(id)) settledTurns.set(id, row.liveTurnEnds);
              return;
            }
          }
          const key = askKey(row);
          const last = probed.get(id);
          if (key === null || (last?.done && key === last.key)) return;
          await doReconcile(id, { askOnly: true, rows });
        });
      });
    },

    // Starts announcing `id` with every turn it has already finished marked
    // handled; a no-op when it is already announced. Pass `seq` when it is known
    // (-1 for a fresh session); otherwise it is read from the events route, and
    // a failure propagates. A question or plan the row still shows as unanswered
    // is news and is announced once.
    // Resolves to null when `id` was already announced; otherwise to an async
    // `includeHeldTurn` for a caller that finds the conductor held after the
    // baseline: it lowers the turn cursor this watch wrote to -1, so the held
    // turn is announced once the conductor settles. It is a no-op once the
    // conductor was pruned or re-added (another baseline), a replay patch moved its
    // turn cursor, or a turn at or
    // above the baseline's was announced since the baseline (`announcedTurns`,
    // which an ask announcement feeds with its own turn); other ask-field writes
    // do not cancel it.
    watch: (id, { seq } = {}) => serialize(async () => {
      if (cursorOf(id)) return null;
      await addCursor(id, { seq });
      const c = cursorOf(id);
      return c && { seq: c.lastHandledTurnSeq, baseline: baselines.get(id) };
    }).then((written) => {
      if (!written) return null;
      announcer.reconcileLogged({ rows: true });
      return async () => {
        const lowered = await serialize(async () => {
          const cur = cursorOf(id);
          if (!cur || baselines.get(id) !== written.baseline || cur.lastHandledTurnSeq !== written.seq) return false;
          if ((announcedTurns.get(id) ?? -Infinity) >= written.seq) return false;
          settledTurns.delete(id);
          await patchCursor(id, { lastHandledTurnSeq: -1, lastHandledMsgId: null });
          return true;
        });
        if (lowered) announcer.reconcileLogged({ rows: true });
      };
    }),

    // For a caller about to answer or decide `id`'s pending ask of `kind`
    // ('question' | 'plan'): marks that ask handled, so the announcer does not
    // announce the ask being answered while the host still shows it, and
    // announces the conductor from then on. It applies whether or not the
    // conductor is already announced. Resolves to an async `undo` for when the
    // host write fails: it puts the ask back and announces it again.
    async holdAsk(id, kind) {
      const held = await serialize(async () => {
        const existing = cursorOf(id);
        if (!existing) return { added: true, prev: null, marked: await addCursor(id, { ask: kind }) };
        const marked = await currentAskId(id, kind);
        if (marked !== null) {
          probed.delete(id);
          await patchCursor(id, { lastHandledAskId: marked });
        }
        return { added: false, prev: existing.lastHandledAskId, marked };
      });
      if (held.added) announcer.reconcileLogged({ rows: true });
      return async () => {
        await serialize(async () => {
          // A newer announcement of this conductor's ask is not overwritten.
          if (held.marked === null || cursorOf(id)?.lastHandledAskId !== held.marked) return;
          probed.delete(id);
          await patchCursor(id, { lastHandledAskId: held.prev });
        });
        announcer.reconcileLogged({ rows: true });
      };
    },
  };

  if (link) {
    link.on('instances', () => { announcer.reconcileLogged({ rows: true }); });
    link.on('open', () => { announcer.reconcileLogged(); });
  }

  return announcer;
}
