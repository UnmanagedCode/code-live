import { Badge } from '@/components/ui/badge';
import { useStore } from '@/lib/useStore';
import { statusView } from '@/lib/controls.js';
import type { AppController } from '@/App';

type BadgeVariant = 'outline' | 'warning' | 'success' | 'destructive';

const STATE_VARIANT: Record<string, BadgeVariant> = {
  idle: 'outline',
  starting: 'warning',
  live: 'success',
  reconnecting: 'warning',
  error: 'destructive',
};

const ROLE_VARIANT: Record<string, BadgeVariant> = {
  Controlling: 'success',
  Viewing: 'outline',
  'No controller': 'warning',
};

export function StatusBar({ controller }: { controller: AppController }) {
  const { session, role, endedError, micPaused, hostConnected } = useStore(controller.store);
  const status = statusView({ session, role, endedError });
  return (
    <header className="flex flex-wrap items-center gap-2 border-b bg-card px-4 py-3">
      <h1 className="mr-auto text-base font-semibold">Code Live</h1>
      <Badge id="state" variant={STATE_VARIANT[status.state] ?? 'outline'}>{status.state}</Badge>
      <Badge id="role" variant={ROLE_VARIANT[status.role ?? ''] ?? 'outline'} hidden={status.role === null}>{status.role ?? ''}</Badge>
      <Badge id="mic" variant="warning" hidden={!micPaused}>Mic paused</Badge>
      <Badge id="host" variant={hostConnected ? 'success' : 'outline'}>{hostConnected ? 'Host connected' : 'Host disconnected'}</Badge>
    </header>
  );
}
