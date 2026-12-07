// A controller stand-in for component tests: the real store shape, with the
// actions recorded instead of run.
import { createStore } from '@/lib/store.js';
import type { AppController } from '@/App';
import type { Session } from '@/lib/controls.js';
import { MODELS } from './fakeEnv';

export function fakeController(initial: Partial<ReturnType<AppController['store']['get']>> = {}) {
  const store = createStore({
    channel: 'open',
    session: null,
    role: 'viewer',
    pending: null,
    confirm: null,
    endedError: null,
    micPaused: false,
    micBlocked: false,
    hostConnected: false,
    models: MODELS,
    modelsError: null,
    modelId: MODELS[0].id,
    ...initial,
  } as ReturnType<AppController['store']['get']>);
  const calls: string[] = [];
  const controller = {
    store,
    start: () => { calls.push('start'); },
    stop: () => { calls.push('stop'); },
    requestTakeover: () => { calls.push('requestTakeover'); },
    confirmTakeover: () => { calls.push('confirmTakeover'); },
    cancelTakeover: () => { calls.push('cancelTakeover'); },
    toggleMic: () => { calls.push('toggleMic'); },
    setModel: (id: string) => { calls.push(`setModel:${id}`); store.set({ modelId: id }); },
  } as unknown as AppController;
  return { store, calls, controller };
}

// A running session as the backend's `state` frame carries it.
export const testSession = (patch: Partial<Session> = {}): Session => ({ id: 's1', model: MODELS[0].id, phase: 'live', hasController: true, epoch: 1, micPaused: false, startedAt: 0, graceRemainingMs: null, ...patch });
