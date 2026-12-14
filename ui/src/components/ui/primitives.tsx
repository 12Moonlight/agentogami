import { forwardRef, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ButtonHTMLAttributes, HTMLAttributes, ReactNode, RefObject } from 'react';
import { CircleAlert, Inbox, type LucideIcon } from 'lucide-react';
import { useScopeAttributes, useText } from '../../i18n';

// Ported with changes from hermes-agent@0a374d167
// apps/desktop/src/components/ui/{button,badge,empty-state,error-state,confirm-dialog}.tsx.
// Existing React/CSS replaces Radix/CVA; native dialog owns modal focus and Escape.
// Design kit v2: `ai` is an action that runs the brain (magenta); `primary` is the view's one main action (indigo). Every button gets the
// kit's click effects from components/ui/clickFx.ts; `aria-busy` shows the loading spinner before the label.
export const Button = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'secondary' | 'quiet' | 'danger' | 'ai';
}>(function Button({ variant = 'secondary', className = '', type = 'button', ...props }, ref) {
  return <button {...props} type={type} ref={ref} className={`ui-button ui-button--${variant} ${className}`} />;
});
/** A choice between a few options (Chat or Work, a list filter). Each option is a toggle button with `aria-pressed`; the chosen one
 * is a soft brand fill with a check (`.ui-segmented__item[aria-pressed="true"]`), never a primary fill: a primary button is the one
 * action of a view (REVIEW.md Phase A, A4). `label` names the group; leave it out when a surrounding group already does. */
export function SegmentedControl<T extends string>({ label, value, options, onChange, disabled = false, className = '' }: {
  label?: string; value: T | undefined; options: { value: T; label: string; disabled?: boolean }[];
  onChange: (value: T) => void; disabled?: boolean; className?: string;
}) {
  return <div {...(label ? { role: 'group', 'aria-label': label } : {})} className={`ui-segmented ${className}`.trim()}>
    {options.map(option => <button type="button" key={option.value} className="ui-segmented__item"
      aria-pressed={value === option.value} disabled={disabled || option.disabled}
      onClick={() => onChange(option.value)}>{option.label}</button>)}
  </div>;
}
/** A labelled control (REVIEW.md Phase A, A7): the label sits above the field and is tied to it by `for` (so a select's accessible name is
 * its label, not the label plus every option), and the helper text sits below it and is read with it. Never rely on a placeholder to say
 * what a field is. */
export function Field({ label, hint, className = '', children }: {
  label: string; hint?: string; className?: string; children: (id: string, describedBy: string | undefined) => ReactNode;
}) {
  const id = useId();
  const hintId = hint ? `${id}-hint` : undefined;
  return <div className={`ui-field ${className}`.trim()}><label htmlFor={id}>{label}</label>{children(id, hintId)}
    {hint && <span id={hintId} className="ui-field__hint">{hint}</span>}</div>;
}
/** A small label. `mark` is for a real status (passed, needs you, failed): it draws a check, an exclamation or a cross before the word, so
 * colour is never the only signal. A count or a plain label (an Inbox number, a channel name) leaves `mark` off and takes the neutral or
 * brand tone (REVIEW.md Phase A review 3). */
export function Badge({ children, tone = 'neutral', mark = false }: {
  children: string | number; tone?: 'neutral' | 'success' | 'warning' | 'danger' | 'brand' | 'ai'; mark?: boolean;
}) { return <span className={`ui-badge ui-badge--${tone}${mark ? ' ui-badge--mark' : ''}`}>{children}</span>; }
/** Design kit v2 test run bar: passed (green), not passed (red) and the rest, in proportion. Decoration: the words beside it say the
 * numbers. The proportions are CSS variables set on the element (no inline style attribute). */
export function TestRunBar({ passed, failed, total }: { passed: number; failed: number; total: number }) {
  const bar = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    bar.current?.style.setProperty('--passed', String(Math.max(0, passed)));
    bar.current?.style.setProperty('--failed', String(Math.max(0, failed)));
    bar.current?.style.setProperty('--rest', String(Math.max(0, total - passed - failed)));
  }, [passed, failed, total]);
  return <span ref={bar} aria-hidden="true" className="ui-test-bar"><span data-part="passed" /><span data-part="failed" /><span data-part="rest" /></span>;
}
/** IconTile: an item's icon in a soft square of its role's colour (indigo by default, magenta for the brain). */
export function IconTile({ icon: Icon, tone = 'primary' }: { icon: LucideIcon; tone?: 'primary' | 'ai' | 'success' | 'danger' }) {
  return <span aria-hidden="true" className={`ui-icon-tile${tone === 'primary' ? '' : ` ui-icon-tile--${tone}`}`}><Icon /></span>;
}
export function Card({ className = '', ...props }: HTMLAttributes<HTMLElement>) {
  return <section {...props} className={`ui-card ${className}`} />;
}
export function EmptyState({ title, description, children, icon = Inbox }: {
  title: string; description?: string; children?: ReactNode; icon?: LucideIcon;
}) { return <div className="ui-empty"><IconTile icon={icon} /><h2>{title}</h2>{description && <p>{description}</p>}{children}</div>; }
export function ErrorState({ title, description, children }: {
  title: string; description?: string; children?: ReactNode;
}) { return <div role="alert" className="ui-error"><IconTile icon={CircleAlert} tone="danger" /><h2>{title}</h2>{description && <p>{description}</p>}{children}</div>; }
export function Loader({ label, cards = false }: { label?: string; cards?: boolean }) {
  const t = useText(); // the default is Studio's own word, in the person's language; a caller's label is used as written
  // Codex@a956835d codex-rs/tui/src/motion.rs:ReducedMotionIndicator pattern:
  // reduced motion uses a static skeleton, never a moving shimmer.
  return <div role="status" aria-label={label ?? t('ui.loading')} className={cards ? 'ui-loader ui-loader--cards' : 'ui-loader'} data-reduced-motion-fallback="static-skeleton"><span /><span /><span />{cards && <><span /><span /><span /></>}</div>;
}
export function Tabs({ label, tabs, value, onChange }: {
  label: string; tabs: { value: string; label: string; content: ReactNode }[];
  value: string; onChange: (value: string) => void;
}) {
  const id = useId();
  const active = tabs.some(tab => tab.value === value) ? value : tabs[0]?.value;
  // Design kit v2: the indicator slides to the chosen tab. It is drawn once, under the row, at the chosen tab's place and width.
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const row = list.current;
    const place = () => {
      const chosen = row?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
      if (!row || !chosen) return;
      row.style.setProperty('--tab-x', `${chosen.offsetLeft}px`);
      row.style.setProperty('--tab-w', `${chosen.offsetWidth}px`);
    };
    place();
    // A web font arriving, or a label changing, resizes a tab without resizing the row: place again when the fonts are ready and watch
    // every tab as well as the row.
    let gone = false;
    document.fonts?.ready.then(() => { if (!gone) place(); });
    const observer = typeof ResizeObserver === 'function' && row ? new ResizeObserver(place) : null;
    if (row) { observer?.observe(row); row.querySelectorAll('[role="tab"]').forEach(tab => observer?.observe(tab, { box: 'border-box' })); }
    return () => { gone = true; observer?.disconnect(); };
  }, [active, tabs.length]);
  return <div className="ui-tabs">
    <div role="tablist" ref={list} aria-label={label} onKeyDown={event => {
      if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key) || !tabs.length) return;
      event.preventDefault();
      const index = tabs.findIndex(tab => tab.value === active);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
        : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
      onChange(tabs[next].value);
      event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
    }}>
      {tabs.map((tab, index) => <button type="button" role="tab" key={tab.value}
        id={`${id}-tab-${index}`} aria-controls={`${id}-panel-${index}`}
        aria-selected={tab.value === active} tabIndex={tab.value === active ? 0 : -1}
        onClick={() => onChange(tab.value)}>{tab.label}</button>)}
      <span aria-hidden="true" className="ui-tab-indicator" />
    </div>
    {tabs.map((tab, index) => <div key={tab.value} role="tabpanel" tabIndex={0}
      id={`${id}-panel-${index}`} aria-labelledby={`${id}-tab-${index}`} hidden={tab.value !== active}>{tab.content}</div>)}
  </div>;
}
export function Dialog({ open, title, children, onClose, returnFocus }: {
  open: boolean; title: string; children: ReactNode; onClose: () => void; returnFocus?: RefObject<HTMLElement>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const element = dialog.current;
    if (!element || !open) return;
    const previous = returnFocus?.current ?? document.activeElement;
    element.showModal();
    element.querySelector<HTMLElement>('[data-dialog-autofocus]')?.focus();
    return () => { element.close(); if (previous instanceof HTMLElement && previous.isConnected) previous.focus(); };
  }, [open, returnFocus]);
  return <dialog ref={dialog} aria-labelledby={titleId} className="ui-dialog" onKeyDown={event => {
    // Chromium can send the boundary Tab to browser chrome. Keep modal cycling
    // inside the task, including Shift+Tab, rather than leaving no focused control.
    if (event.key !== 'Tab') return;
    const controls = [...event.currentTarget.querySelectorAll<HTMLElement>('button, input, select, textarea, a[href], [tabindex]')]
      .filter(control => control.tabIndex >= 0 && !control.hasAttribute('disabled') && control.getClientRects().length > 0);
    const first = controls[0];
    const last = controls[controls.length - 1];
    if (!first) { event.preventDefault(); return; }
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  }}
    onCancel={event => { event.preventDefault(); closeRef.current(); }}>
    <h2 id={titleId}>{title}</h2>{open && children}
  </dialog>;
}
export function ConfirmDialog({ open, title, description, confirmLabel, confirmVariant = 'primary', onClose, onConfirm }: {
  open: boolean; title: string; description?: string; confirmLabel?: string;
  confirmVariant?: 'primary' | 'danger'; onClose: () => void; onConfirm: () => void | Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const inFlight = useRef(false);
  const t = useText();
  useEffect(() => { if (open) setError(''); }, [open]);
  async function confirm() {
    if (inFlight.current) return;
    inFlight.current = true; setBusy(true); setError('');
    try { await onConfirm(); onClose(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : t('ui.couldNotFinishRetry')); }
    finally { inFlight.current = false; setBusy(false); }
  }
  // No success timer: state follows the result immediately.
  return <Dialog open={open} title={title} onClose={() => { if (!inFlight.current) onClose(); }}>
    {description && <p>{description}</p>}
    {error && <ErrorState title={t('ui.couldNotFinish')} description={error} />}
    <div className="ui-actions"><Button disabled={busy} onClick={onClose}>{t('ui.cancel')}</Button>
      <Button variant={confirmVariant} data-dialog-autofocus disabled={busy} aria-busy={busy || undefined} onClick={() => void confirm()}>{busy ? t('ui.working') : confirmLabel ?? t('ui.confirm')}</Button></div>
  </Dialog>;
}
/** A short notice in the bottom corner. It goes on its own after `timeoutMs` (about five seconds) and is always dismissable; it is
 * kept while keyboard focus is inside it, so a person who has tabbed to Dismiss is not interrupted. The text is a live status. */
export function Toast({ message, onDismiss, timeoutMs = 5000 }: { message: string; onDismiss: () => void; timeoutMs?: number }) {
  const t = useText();
  const scope = useScopeAttributes(); // the toast is rendered outside the app shell, so it carries the language itself
  const box = useRef<HTMLDivElement>(null);
  const dismiss = useRef(onDismiss);
  useEffect(() => { dismiss.current = onDismiss; });
  useEffect(() => {
    let timer = 0;
    const arm = () => {
      timer = window.setTimeout(() => {
        if (box.current?.contains(document.activeElement)) arm();
        else dismiss.current();
      }, timeoutMs);
    };
    arm();
    return () => window.clearTimeout(timer);
  }, [message, timeoutMs]);
  return <div ref={box} className="ui-toast" {...scope}><span role="status">{message}</span><Button variant="quiet" onClick={onDismiss}>{t('ui.dismiss')}</Button></div>;
}
