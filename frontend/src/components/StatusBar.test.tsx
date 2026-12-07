// Pins the status badges: the state badge shows the session's phase (idle
// without one, error after a failure), the role badge names this page's role
// and is hidden without a session, the Mic paused badge is hidden unless the
// mic is paused, and the host badge says whether code-conductor's link is up.
import { describe, expect, it } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { StatusBar } from './StatusBar';
import { fakeController, testSession as session } from '@/test/fakeController';


describe('StatusBar', () => {
  it('follows the session, the role, the pause and the host link', () => {
    const { store, controller } = fakeController();
    const { container } = render(<StatusBar controller={controller} />);
    const badge = (id: string) => container.querySelector<HTMLElement>(`#${id}`)!;
    expect(screen.getByRole('heading', { name: 'Code Live' })).toBeTruthy();
    expect([badge('state').textContent, badge('role').hidden, badge('mic').hidden, badge('host').textContent]).toEqual(['idle', true, true, 'Host disconnected']);
    for (const [phase, role, hasController, roleText] of [['starting', 'controller', true, 'Controlling'], ['live', 'viewer', true, 'Viewing'], ['reconnecting', 'viewer', false, 'No controller']] as const) {
      act(() => store.set({ session: session({ phase, hasController }), role }));
      expect([badge('state').textContent, badge('role').hidden, badge('role').textContent]).toEqual([phase, false, roleText]);
    }
    act(() => store.set({ session: null, role: 'viewer', endedError: 'Gemini closed' }));
    expect([badge('state').textContent, badge('role').hidden]).toEqual(['error', true]);
    act(() => store.set({ micPaused: true, hostConnected: true }));
    expect([badge('mic').hidden, badge('mic').textContent, badge('host').textContent]).toEqual([false, 'Mic paused', 'Host connected']);
  });
});
