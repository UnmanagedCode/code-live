// Pins the session controls: the one primary button's label, action, disabled
// and aria-busy per channel, session, role and pending request, and which
// controller action its click runs; the Pause button shown only to the
// controller, with its enablement, label and aria-pressed; the inline takeover
// confirmation (an alertdialog named by its question) and its two buttons; and
// the model select: each model with its hint, the session's model and disabled
// while a session exists, disabled with a loading hint (and no placeholder
// option) until the models arrive, and with an unavailable hint instead when
// they failed to load.
import { describe, expect, it } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SessionControls, TAKEOVER_QUESTION } from './SessionControls';
import { fakeController, testSession as session } from '@/test/fakeController';
import { MODELS } from '@/test/fakeEnv';

describe('SessionControls', () => {

  it('the primary button follows the channel, session, role and pending request', () => {
    const { store, controller } = fakeController();
    render(<SessionControls controller={controller} />);
    const button = () => document.getElementById('primary') as HTMLButtonElement;
    const cases = [
      [{ session: null }, 'Start', 'start', false, false],
      [{ session: null, pending: 'start' }, 'Starting…', 'start', true, true],
      [{ session: session(), role: 'controller' }, 'Stop', 'stop', false, false],
      [{ session: session({ phase: 'starting' }), role: 'controller' }, 'Stop', 'stop', false, false],
      [{ session: session(), role: 'viewer' }, 'Take over', 'takeover', false, false],
      [{ session: session(), role: 'viewer', pending: 'takeover' }, 'Taking over…', 'takeover', true, true],
      [{ session: null, channel: 'down' }, 'Start', 'start', true, false],
    ] as const;
    for (const [patch, name, action, disabled, busy] of cases) {
      act(() => store.set(Object.assign({ channel: 'open', session: null, role: 'viewer', pending: null }, patch) as never));
      expect(button().textContent, name).toBe(name);
      expect(screen.getByRole('button', { name }), name).toBe(button());
      expect(button().dataset.action, name).toBe(action);
      expect(button().disabled, name).toBe(disabled);
      expect(button().getAttribute('aria-busy'), name).toBe(String(busy));
    }
  });

  it('the Pause button is the controller\'s only, enabled while live or reconnecting, and shows the pause', () => {
    const { store, controller } = fakeController({ session: session(), role: 'viewer' });
    render(<SessionControls controller={controller} />);
    const pause = () => document.getElementById('pause') as HTMLButtonElement | null;
    expect(pause()).toBeNull();
    for (const [phase, enabled] of [['starting', false], ['live', true], ['reconnecting', true]] as const) {
      act(() => store.set({ session: session({ phase }), role: 'controller' }));
      expect(pause()!.disabled, phase).toBe(!enabled);
    }
    act(() => store.set({ session: session() }));
    expect([pause()!.textContent, pause()!.getAttribute('aria-pressed')]).toEqual(['Pause mic', 'false']);
    act(() => store.set({ micPaused: true }));
    expect([pause()!.textContent, pause()!.getAttribute('aria-pressed')]).toEqual(['Resume mic', 'true']);
    expect(screen.getByRole('button', { name: 'Resume mic', pressed: true })).toBe(pause());
  });

  it('clicks reach the controller action the button shows', async () => {
    const user = userEvent.setup();
    const { store, calls, controller } = fakeController();
    render(<SessionControls controller={controller} />);
    await user.click(screen.getByRole('button', { name: 'Start' }));
    act(() => store.set({ session: session(), role: 'controller' }));
    await user.click(screen.getByRole('button', { name: 'Stop' }));
    await user.click(screen.getByRole('button', { name: 'Pause mic' }));
    act(() => store.set({ role: 'viewer' }));
    await user.click(screen.getByRole('button', { name: 'Take over' }));
    act(() => store.set({ pending: 'takeover' }));
    await user.click(screen.getByRole('button', { name: 'Taking over…' }));
    expect(calls).toEqual(['start', 'stop', 'toggleMic', 'requestTakeover']);
  });

  it('the takeover confirmation is an alertdialog named by its question, with Take over and Cancel', async () => {
    const user = userEvent.setup();
    const { store, calls, controller } = fakeController({ session: session() });
    render(<SessionControls controller={controller} />);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    act(() => store.set({ confirm: { sessionId: 's1', epoch: 1 } }));
    const dialog = screen.getByRole('alertdialog', { name: TAKEOVER_QUESTION });
    const yes = within(dialog).getByRole('button', { name: 'Take over' });
    await user.click(yes);
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(calls).toEqual(['confirmTakeover', 'cancelTakeover']);
    act(() => store.set({ channel: 'down' }));
    expect(yes.hasAttribute('disabled')).toBe(true);
    act(() => store.set({ confirm: null }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it("while a session exists the model select shows the session's model and is disabled", () => {
    const { store, controller } = fakeController();
    render(<SessionControls controller={controller} />);
    const select = screen.getByRole('combobox', { name: 'Model' }) as HTMLSelectElement;
    expect([select.value, select.disabled]).toEqual([MODELS[0].id, false]);
    act(() => store.set({ session: session({ model: 'slow' }) }));
    expect([select.value, select.disabled]).toEqual(['slow', true]);
    act(() => store.set({ session: null }));
    expect([select.value, select.disabled]).toEqual([MODELS[0].id, false]);
  });

  it('the model select lists each model with its hint, and a change selects it', async () => {
    const user = userEvent.setup();
    const { calls, controller } = fakeController();
    render(<SessionControls controller={controller} />);
    const select = screen.getByRole('combobox', { name: 'Model' }) as HTMLSelectElement;
    expect([...select.options].map((o) => [o.value, o.textContent])).toEqual([[MODELS[0].id, 'Gemini 3.8 Live'], ['slow', 'Slow (tool calls usually fail)']]);
    expect(select.value).toBe(MODELS[0].id);
    await user.selectOptions(select, 'slow');
    expect(calls).toEqual(['setModel:slow']);
    expect(select.value).toBe('slow');
  });

  it('while the models load, the select is disabled with a loading hint and holds no option', () => {
    const { store, controller } = fakeController({ models: [], modelId: '' });
    render(<SessionControls controller={controller} />);
    const select = screen.getByRole('combobox', { name: 'Model' }) as HTMLSelectElement;
    expect(select.disabled).toBe(true);
    expect(select.options).toHaveLength(0);
    expect(screen.getByText('Loading models…')).toBeTruthy();
    act(() => store.set({ models: MODELS, modelId: MODELS[0].id }));
    expect(select.disabled).toBe(false);
    expect(screen.queryByText('Loading models…')).toBeNull();
  });

  it('when the models failed to load, the empty select says they are unavailable instead of loading', () => {
    const { controller } = fakeController({ models: [], modelId: '', modelsError: 'HTTP 503' });
    render(<SessionControls controller={controller} />);
    const select = screen.getByRole('combobox', { name: 'Model' }) as HTMLSelectElement;
    expect(select.disabled).toBe(true);
    expect(select.options).toHaveLength(0);
    expect(screen.getByText('Models unavailable')).toBeTruthy();
    expect(screen.queryByText('Loading models…')).toBeNull();
  });
});
