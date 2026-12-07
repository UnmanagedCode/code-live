import { LoaderCircleIcon, MicIcon, MicOffIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { NativeSelect } from '@/components/ui/native-select';
import { useStore } from '@/lib/useStore';
import { micButtonView, primaryButtonView } from '@/lib/controls.js';
import type { AppController } from '@/App';

export const TAKEOVER_QUESTION = 'A session is running on another device — take over?';

export function SessionControls({ controller }: { controller: AppController }) {
  const { channel, session, role, pending, confirm, micPaused, models, modelsError, modelId } = useStore(controller.store);
  const primary = primaryButtonView({ channel, session, role, pending });
  const pause = micButtonView({ session, role, micPaused });
  const loading = models.length === 0;
  const onPrimary = () => {
    if (primary.action === 'start') controller.start();
    else if (primary.action === 'stop') controller.stop();
    else controller.requestTakeover();
  };

  return (
    <section aria-label="Session" className="flex flex-col gap-3 border-b px-4 py-3">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
        <div className="flex min-w-0 flex-col gap-1.5">
          <Label htmlFor="model">Model</Label>
          <div className="flex items-center gap-2">
            <NativeSelect
              id="model"
              className="w-full sm:w-auto sm:min-w-56"
              value={session ? session.model : modelId}
              disabled={loading || session !== null}
              onChange={(e) => controller.setModel(e.target.value)}
            >
              {models.map((m) => (
                <option key={m.id} value={m.id}>{m.hint ? `${m.label} (${m.hint})` : m.label}</option>
              ))}
            </NativeSelect>
            {loading && <span className="text-sm whitespace-nowrap text-muted-foreground">{modelsError ? 'Models unavailable' : 'Loading models…'}</span>}
          </div>
        </div>
        <div className="flex gap-2">
          <Button
            id="primary"
            type="button"
            className="h-10 flex-1 sm:h-9 sm:flex-none"
            variant={primary.variant}
            data-action={primary.action}
            disabled={primary.disabled}
            aria-busy={primary.busy}
            onClick={onPrimary}
          >
            {primary.busy && <LoaderCircleIcon className="animate-spin" aria-hidden />}
            {primary.label}
          </Button>
          {pause.shown && (
            <Button
              id="pause"
              type="button"
              className="h-10 flex-1 sm:h-9 sm:flex-none"
              variant={pause.pressed ? 'secondary' : 'outline'}
              disabled={pause.disabled}
              aria-pressed={pause.pressed}
              onClick={() => controller.toggleMic()}
            >
              {pause.pressed ? <MicOffIcon aria-hidden /> : <MicIcon aria-hidden />}
              {pause.label}
            </Button>
          )}
        </div>
      </div>
      {confirm && (
        // Inline, not a modal dialog: a modal's scroll lock injects a style element, which the CSP forbids.
        <div
          id="takeover-confirm"
          role="alertdialog"
          aria-labelledby="takeover-question"
          className="flex flex-col gap-2 rounded-lg border border-warning/30 bg-warning/8 px-4 py-3 text-sm sm:flex-row sm:items-center"
        >
          <p id="takeover-question" className="sm:mr-auto">{TAKEOVER_QUESTION}</p>
          <div className="flex gap-2">
            <Button id="takeover-yes" type="button" className="h-10 flex-1 sm:h-9 sm:flex-none" disabled={channel !== 'open'} onClick={() => controller.confirmTakeover()}>Take over</Button>
            <Button id="takeover-cancel" type="button" variant="outline" className="h-10 flex-1 sm:h-9 sm:flex-none" onClick={() => controller.cancelTakeover()}>Cancel</Button>
          </div>
        </div>
      )}
    </section>
  );
}
