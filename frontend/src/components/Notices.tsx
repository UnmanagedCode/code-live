import { CircleAlertIcon, InfoIcon, MicOffIcon } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { useStore } from '@/lib/useStore';
import type { AppController } from '@/App';

// Page-level notices derived from the controller and settings state. Display
// only: none of them blocks a control.
export function Notices({ controller, onOpenSettings }: { controller: AppController; onOpenSettings: () => void }) {
  const { modelsError, micBlocked, channel } = useStore(controller.store);
  const { settled, loadError, apiKey } = useStore(controller.settings.store);
  const backendError = modelsError ?? loadError;
  const channelDown = channel === 'down';
  const noKey = settled && !loadError && apiKey?.set === false;
  if (!backendError && !channelDown && !noKey && !micBlocked) return null;

  return (
    <div className="flex flex-col gap-2 px-4 pt-3">
      {(backendError || channelDown) && (
        <Alert variant="destructive" data-notice="backend">
          <CircleAlertIcon aria-hidden />
          <AlertDescription>
            {backendError
              ? `Can't reach the code-live backend: ${backendError}. Reload the page once it is back.`
              : "Can't reach the code-live backend: the live connection dropped. Reconnecting…"}
          </AlertDescription>
        </Alert>
      )}
      {micBlocked && (
        <Alert variant="destructive" data-notice="mic-blocked">
          <MicOffIcon aria-hidden />
          <AlertDescription>Microphone blocked: allow microphone access for this page, then Stop and Start again.</AlertDescription>
        </Alert>
      )}
      {noKey && (
        <Alert variant="info" role="status" data-notice="no-key">
          <InfoIcon aria-hidden />
          <AlertDescription className="flex flex-wrap items-center gap-x-1">
            No Gemini API key set. Add one in Settings to start a session.
            <Button type="button" variant="link" className="h-auto p-0" onClick={onOpenSettings}>Open Settings</Button>
          </AlertDescription>
        </Alert>
      )}
    </div>
  );
}
