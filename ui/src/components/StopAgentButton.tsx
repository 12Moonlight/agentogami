import { useEffect, useState } from 'react';
import { useText } from '../i18n';
import { Button, ConfirmDialog } from './ui/primitives';

/** Stop a live agent: a button that says what it stops, and one small confirmation before the stop request (visitors see the agent as
 * unavailable until it starts again). Cancelling sends nothing. `ask`: open the confirmation once when the page is reached for it (the Go
 * live menu's "Stop <name>" when the plan's live agents are in use); the stop itself is still the person's click in the dialog. */
export function StopAgentButton({ disabled, onStop, ask = false, onAsked }: {
  disabled?: boolean; onStop: () => Promise<unknown> | void; ask?: boolean; onAsked?: () => void;
}) {
  const t = useText();
  const [open, setOpen] = useState(false);
  useEffect(() => { if (ask) { setOpen(true); onAsked?.(); } }, [ask]);   // eslint-disable-line react-hooks/exhaustive-deps
  return <>
    <Button disabled={disabled} onClick={() => setOpen(true)}>{t('live.stop')}</Button>
    <ConfirmDialog open={open} title={t('live.stop.title')} description={t('live.stop.body')} confirmLabel={t('live.stop')} confirmVariant="danger"
      onClose={() => setOpen(false)} onConfirm={async () => { await onStop(); }} />
  </>;
}
