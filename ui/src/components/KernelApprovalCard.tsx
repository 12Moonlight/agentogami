import { useEffect, useRef, useState } from 'react';
import type { DecisionBody, PendingApprovalView } from '../api/generated';
import { ApiFixError, getApiAuthRevision } from '../api/client';
import { decideApproval } from '../api/approvalClient';
import { notifyBuildDecided } from '../api/blueprintClient';
import { refreshBuildApproval } from '../api/buildCardClient';
import { useApiAuthRevision } from '../hooks/useApiAuthRevision';
import { Button, Card, ErrorState } from './ui/primitives';
import { approvalPresentation, databaseScope, emailScope } from './approvalPresentation';
import { approvalHeading } from './approvalWords';
import { hostPhrase } from './hostPhrases';
import { BuildCard, type BuildCardState } from './BuildCard';
import { AdvancedScope, useLanguage, useScopeAttributes, useText, type MessageKey } from '../i18n';
import { useViewMode } from '../store/viewMode';
import '../chat/bidi.css';
import './KernelApprovalCard.css';

export type ApprovalDecisionCommitted = {
  approvalId: string; revision: number; decision: DecisionBody['decision']; message: string; note?: string;
  /** A build card's decision (P59 keeps a record of those in the conversation history). */
  build?: boolean;
};
export type KernelApprovalCardProps = {
  approval: PendingApprovalView;
  active?: boolean;
  onPendingChange?: (pending: boolean) => void;
  onRefresh: () => void | Promise<void>;
  onCommitted?: (decision: ApprovalDecisionCommitted) => void;
  onRequestChanges?: (note: string) => void;
  onDismiss?: () => void;
};

// Ported from openclaw@c074824a27c96d3983043f9eeb33823cd1772d8c
// ui/src/components/exec-approval-card.ts:approvalRemainingLabel and
// ui/src/lib/format.ts:formatCountdown, with changes: the words come from the message file (English without a translator).
export function approvalRemainingLabel(deadline: number, now: number, t?: (key: MessageKey, vars?: Record<string, string | number>) => string, language = 'en'): string {
  if (!Number.isFinite(deadline) || deadline <= now) return t ? t('approval.expired') : 'Expired';
  const seconds = Math.max(0, Math.ceil((deadline - now) / 1000));
  // The digits are the language's own (Persian digits in a Persian page), as every other number on the page; English is unchanged.
  const digits = (value: number, width: number) => new Intl.NumberFormat(language, { minimumIntegerDigits: width, useGrouping: false }).format(value);
  const time = `${digits(Math.floor(seconds / 60), 1)}:${digits(seconds % 60, 2)}`;
  return t ? t('approval.expires', { time }) : `Expires in ${time}`;
}

/** D12 (e2e lane A): after a decision made by keyboard the focused button is gone and focus used to fall to the page body. The
 * acknowledged decision line takes it (it is a status line, so a screen reader reads it too), only when focus was lost. */
export function DecisionLine({ message }: { message: string }) {
  const line = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    const active = document.activeElement;
    if (!active || active === document.body) line.current?.focus({ preventScroll: true });
  }, []);
  return <p role="status" tabIndex={-1} ref={line}>{message}</p>;
}

/** The seal beside the card's title: a small envelope whose flap folds shut over what was shown, then a diamond lands on it (the motion
 * is in KernelApprovalCard.css). It plays once for each approval, as the brand's other reveals do, and when the person can see it: a
 * tall card scrolls to its decision row, so the envelope at its top may be far above the screen, and an inbox card on a phone is drawn
 * but hidden until its row is opened. Until it first comes into view the envelope waits open (`wait`); then it plays and the flag is kept
 * per approval id for the visit (the brand's `bm-reveal:<place>` key), so a refresh, a card closed and reopened, or another place showing
 * the same approval, find the envelope already sealed. A browser without IntersectionObserver plays it at once. */
function ApprovalSeal({ id }: { id: string }) {
  const key = `bm-reveal:seal:${id}`;
  const node = useRef<SVGSVGElement>(null);
  const [state, setState] = useState<'wait' | 'reveal' | 'static'>(() => {
    try { return sessionStorage.getItem(key) ? 'static' : 'wait'; } catch { return 'static'; }
  });
  useEffect(() => {
    if (state !== 'wait') return;
    const play = () => {
      try { sessionStorage.setItem(key, '1'); } catch { /* storage blocked: the reveal just won't be remembered */ }
      setState('reveal');
    };
    if (!node.current || typeof IntersectionObserver !== 'function') { play(); return; }
    const watch = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) { watch.disconnect(); play(); } });
    watch.observe(node.current);
    return () => watch.disconnect();
  }, [state, key]);
  return <svg ref={node} className="approval-seal" data-state={state} viewBox="0 -6 80 66" aria-hidden="true" focusable="false">
    <rect className="approval-seal-body" x="2" y="20" width="76" height="38" rx="3" />
    <polygon className="approval-seal-flap" points="2,20 78,20 40,46" />
    <polygon className="approval-seal-diamond" points="40,31 46,37 40,43 34,37" />
  </svg>;
}

export function KernelApprovalCard(props: KernelApprovalCardProps) {
  const authRevision = useApiAuthRevision();
  return <ApprovalCardState key={`${authRevision}:${props.approval.approval_id}:${props.approval.revision}`}
    {...props} authRevision={authRevision} />;
}

function ApprovalCardState({ approval, active = true, onPendingChange, onRefresh, onCommitted, onRequestChanges, onDismiss, authRevision }: KernelApprovalCardProps & { authRevision: number }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [committed, setCommitted] = useState<ApprovalDecisionCommitted | null>(null);
  const [closed, setClosed] = useState(false);
  const [now, setNow] = useState(Date.now);
  const [editing, setEditing] = useState(false);
  const [note, setNote] = useState('');
  const [refreshError, setRefreshError] = useState('');
  // a change of audience or profile on the build card changes what this approval is bound to. Until the card is read
  // again, approving is off: the host would refuse the old approval, and the client must not approve what they did not see.
  const [choice, setChoice] = useState<BuildCardState>('idle');
  const { advanced } = useViewMode();
  const t = useText();
  const { language } = useLanguage();
  const scope = useScopeAttributes();
  const reopen = useRef<HTMLButtonElement>(null);
  const cardEnd = useRef<HTMLDivElement>(null);
  const inFlight = useRef(false);
  const mounted = useRef(true);
  const refreshCallback = useRef(onRefresh);
  refreshCallback.current = onRefresh;
  const deadline = Date.parse(approval.expires_at);
  const expired = !Number.isFinite(deadline) || deadline <= now;
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { if (closed) reopen.current?.focus(); }, [closed]);
  // N3: a card that opens below the fold brings its END into view (the nearest edge, nothing else moves), so the decision row sits at its
  // place under the card's last line; it then stays in reach by sticking (approval-decision) while the person reads upwards. The mark is
  // after the row: scrolling to the row itself did nothing, because a stuck row already counts as in view and then covered the text.
  // It runs once for the card, and not for a card that is already decided or closed.
  useEffect(() => {
    if (active && !committed && !closed) cardEnd.current?.scrollIntoView({ block: 'nearest', behavior: 'auto' });
  }, [active, committed, closed]);
  useEffect(() => {
    if (committed || !active) return;
    let refreshed = false;
    const tick = () => {
      const current = Date.now();
      setNow(current);
      if ((!Number.isFinite(deadline) || deadline <= current) && !refreshed) {
        refreshed = true;
        void Promise.resolve().then(() => refreshCallback.current()).catch(() => {});
      }
    };
    tick();
    // OpenClaw ApprovalCountdown polls every 1,000 ms; release our own timer.
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [deadline, committed, active]);
  const presentation = approvalPresentation(approval);
  // The card's own words are translated; a description from the host or the agent is shown as it was written.
  const task = 'task' in presentation ? presentation.task : null;
  const label = 'scope' in presentation ? t('approval.db.label') : presentation.build ? t('approval.build.label')
    : approval.description ? (language === 'en' ? presentation.decisionLabel : hostPhrase(presentation.decisionLabel, t)) : task ? t('approval.task.label') : t('approval.thisAction');
  const dbScope = 'scope' in presentation ? (presentation.scope as ReturnType<typeof databaseScope>) : null;
  const email = dbScope ? null : emailScope(approval);
  // Security & privacy (T05.14 / T05.28): Simple view renders only verified typed scopes (`BuildCard`, `databaseScope`, `taskScope`,
  // `emailScope`) so raw untyped payloads or internal identifiers never leak; Advanced view lets developers inspect custom `approval.args`.
  const customArgs = advanced && !presentation.build && !dbScope && !task && !email && approval.args && typeof approval.args === 'object' && !Array.isArray(approval.args)
    ? Object.entries(approval.args as Record<string, unknown>) : [];
  const formatArg = (val: unknown): string => {
    if (val === null || val === undefined) return '—';
    if (typeof val === 'string') return val;
    if (typeof val === 'number' || typeof val === 'boolean') return String(val);
    try { return JSON.stringify(val, null, 2); } catch { return String(val); }
  };
  const refresh = () => { void Promise.resolve().then(onRefresh).catch(() => {}); };
  const disabled = !active || busy || Boolean(error) || expired || approval.status !== 'pending';
  //  (P9): an internal audience the design forced over the untouched default is built only once the client selected it
  // themselves; the card says so, and the host refuses the build otherwise.
  const mustChoose = presentation.build && 'card' in presentation && presentation.card.audience?.needsClientChoice === true;
  const approveDisabled = disabled || choice !== 'idle' || mustChoose;

  /** D10 (e2e lane A): "Refresh approval" after a build choice was saved but the card could not be prepared again (the network
   * dropped on the refresh route) used to only read the approvals again: the card stayed the old one, a dead end. It now asks the
   * host to prepare the card again (the same idempotent route the choice used), then reads the approvals. A route that still fails
   * says so and keeps the card held; a 404 (no card waiting) just reads again. */
  async function refreshCard() {
    const ws = presentation.build && 'card' in presentation ? presentation.card.workspaceId : null;
    setRefreshError('');
    try {
      if (choice === 'saved' && ws !== null) {
        try { await refreshBuildApproval(ws); }
        catch (failure) {
          if (!(failure instanceof ApiFixError && failure.status === 404)) {
            const status = failure instanceof ApiFixError ? failure.status : 0;
            if (mounted.current && authRevision === getApiAuthRevision()) setRefreshError(t(status === 409 ? 'buildcard.refresh.conflict' : 'buildcard.refresh.failed'));
            return;
          }
        }
      }
      await onRefresh();
      if (mounted.current && authRevision === getApiAuthRevision()) setError('');
    } catch { /* the approvals are read again by the owner; a failed read keeps this card as it was */ }
  }

  async function decide(decision: DecisionBody['decision'], note?: string) {
    // Ported from hermes-agent@0a374d167
    // apps/desktop/src/components/assistant-ui/tool/approval.tsx:ApprovalCard.respond, with changes.
    // Guard the synchronous click boundary; state alone cannot stop two clicks.
    if (!active || inFlight.current || committed || error || !Number.isFinite(deadline) || deadline <= Date.now()
      || approval.status !== 'pending' || authRevision !== getApiAuthRevision()) return;
    if (decision === 'approve' && (choice !== 'idle' || mustChoose)) return;
    inFlight.current = true;
    setBusy(true);
    setError('');
    onPendingChange?.(true);
    try {
      const result = await decideApproval(approval, decision, note);
      if (!mounted.current || authRevision !== getApiAuthRevision()) return;
      const expected = decision === 'deny' ? 'denied' : decision === 'request_changes' ? 'superseded' : 'approved';
      if (result.approval_id !== approval.approval_id || !Number.isInteger(result.revision)
        || result.revision <= approval.revision || result.status !== expected) {
        setError(t('approval.error.confirm'));
        refresh();
        return;
      }
      // Ported from codex@a956835d codex-rs/tui/src/history_cell/approvals.rs:new_approval_decision_cell:
      // one acknowledged decision becomes one plain transcript line.
      const message = {
        approve: presentation.build ? t('approval.decision.build', { label }) : t('approval.decision.approve', { label }),
        approve_for_session: t('approval.decision.session', { label }),
        deny: t('approval.decision.deny', { label }), request_changes: t('approval.decision.changes', { label }),
      }[decision];
      const event = { approvalId: result.approval_id, revision: result.revision, decision, message, build: Boolean(presentation.build),
        ...(note === undefined ? {} : { note }) };
      setCommitted(event);
      onCommitted?.(event);
      // The host commits the approved build just after this acknowledgment: the page's blueprint and review read it again.
      if (presentation.build && decision === 'approve') notifyBuildDecided();
      if (decision === 'request_changes') onRequestChanges?.(note ?? '');
      refresh();
    } catch (failure) {
      if (!mounted.current || authRevision !== getApiAuthRevision()) return;
      setError(failure instanceof ApiFixError && failure.status === 409 ? t('approval.error.changed') : t('approval.error.save'));
      refresh();
    } finally {
      inFlight.current = false;
      if (mounted.current && authRevision === getApiAuthRevision()) {
        setBusy(false);
        onPendingChange?.(false);
      }
    }
  }

  // A canonical pending-list removal hides controls while the same mounted
  // owner waits for its POST ACK. It does not imply that the POST succeeded.
  if (!active) return null;
  if (committed) return <DecisionLine message={committed.message} />;
  if (closed) return <Button ref={reopen} onClick={() => setClosed(false)} onKeyDown={event => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); }
  }}>{t('approval.reopen')}</Button>;
  return <Card className="approval-card" aria-label={t('approval.region')} {...scope} onKeyDown={event => {
    // Hermes DESIGN.md: one cancel gesture closes only the top surface. No
    // decision is posted, and the underlying run never receives this Escape.
    if (event.key === 'Escape' && !event.defaultPrevented) {
      event.preventDefault(); event.stopPropagation(); setClosed(true); onDismiss?.();
    }
  }}>
    <ApprovalSeal id={approval.approval_id} />
    <h3 dir="auto" className="bidi-auto">{presentation.build ? t('buildcard.title') : dbScope ? t('approval.db.title') : email ? t('approval.email.title') : approvalHeading(approval, t, language)}</h3>
    {email && <dl aria-label={t('approval.email.region')}>
      <dt>{t('approval.email.to')}</dt><dd translate="no" dir="ltr">{email.to}</dd>
      <dt>{t('approval.email.subject')}</dt><dd className="break-words bidi-auto" dir="auto">{email.subject}</dd>
      <dt>{t('approval.email.body')}</dt><dd className="approval-email-body break-words bidi-auto" dir="auto">{email.body}</dd>
    </dl>}
    {email && <p>{t('approval.email.note')}</p>}
    {task && !dbScope && <dl aria-label={t('approval.task.region')}>
      <dt>{t('approval.db.goal')}</dt><dd className="break-words bidi-auto" dir="auto">{task.goal}</dd>
      {task.doneWhen.length > 0 && <><dt>{t('approval.task.doneWhen')}</dt>
        <dd><ul>{task.doneWhen.map(item => <li key={item} className="bidi-auto" dir="auto">{item}</li>)}</ul></dd></>}
      {task.scoped && task.hosts.length === 0 && task.refs.length === 0 && <><dt>{t('approval.db.connect')}</dt><dd>{t('approval.db.nothing')}</dd></>}
    </dl>}
    {dbScope && <dl aria-label={t('approval.db.region')}>
      <dt>{t('approval.db.goal')}</dt><dd className="break-words bidi-auto" dir="auto">{dbScope.goal}</dd>
      <dt>{t('approval.db.connect')}</dt><dd>{dbScope.hosts.length ? dbScope.hosts.map(host => <span key={host} translate="no" dir="ltr">{host} </span>) : t('approval.db.nothing')}</dd>
      <dt>{t('approval.db.credentials')}</dt><dd>{dbScope.refs.length ? <span translate="no" dir="ltr">{dbScope.refs.join(', ')}</span> : t('approval.db.none')}
        <p>{t('approval.db.note')}</p></dd>
      {dbScope.packageIndex && <><dt>{t('approval.db.installs')}</dt><dd className="break-words" translate="no" dir="ltr">{dbScope.packageIndex}</dd></>}
      <dt>{t('approval.db.ends')}</dt><dd>{dbScope.expires}</dd>
    </dl>}
    {presentation.build && ('card' in presentation
      ? <BuildCard card={presentation.card} model={presentation.model} queries={presentation.queries}
          onState={setChoice} onChanged={refresh} />
      : <p>{t('buildcard.unavailable')}</p>)}
    {customArgs.length > 0 && <AdvancedScope><dl className="approval-args" aria-label={t('approval.args.region')}>
      {customArgs.map(([argKey, argVal]) => <div key={argKey} className="approval-arg-row">
        <dt className="approval-arg-key" translate="no" dir="ltr">{argKey}</dt>
        <dd className="approval-arg-val break-words bidi-auto" dir="auto">{formatArg(argVal)}</dd>
      </div>)}
    </dl></AdvancedScope>}
    {/* N3 (e2e lane B re-run): a tall card used to leave Allow once / Deny under the composer. The time left, what went wrong and the
        decision buttons form one block that sticks to the bottom of whatever scrolls (the conversation, the Inbox) while the card is
        taller than the room it has. */}
    <div className="approval-decision">
    <p role="timer" aria-live="off">{approvalRemainingLabel(deadline, now, t, language)}</p>
    {error && <ErrorState title={error} />}
    {refreshError && <p role="alert">{refreshError}</p>}
    <div className="ui-actions">
      <Button variant={presentation.build ? 'primary' : 'secondary'} disabled={presentation.build ? approveDisabled : disabled}
        onClick={() => { void decide('approve'); }}>{presentation.build ? t('buildcard.approve') : t('approval.allowOnce')}</Button>
      {/* A build under a session grant has no card of its own and authorizes nothing: never offered for a build. */}
      {!presentation.build && approval.allow_for_session === true && <Button disabled={disabled}
        onClick={() => { void decide('approve_for_session'); }}>{t('approval.allowSession')}</Button>}
      <Button variant="danger" disabled={disabled} onClick={() => { void decide('deny'); }}>{t('approval.deny')}</Button>
      <Button disabled={disabled} onClick={() => setEditing(true)}>{t('approval.requestChanges')}</Button>
      {(error || choice === 'saved') && <Button onClick={() => { void refreshCard(); }}>{t('approval.refresh')}</Button>}
    </div>
    </div>
    <div ref={cardEnd} className="approval-end" aria-hidden="true" />
    {editing && <form onSubmit={event => {
      event.preventDefault(); void decide('request_changes', note || undefined);
    }}>
      <label>{t('approval.changes.label')}
        {/* approval_routes.MAX_NOTE_CHARS is 500; no argument-editing control. */}
        <textarea value={note} maxLength={500} disabled={disabled}
          onChange={event => setNote(event.target.value)} />
      </label>
      <div className="ui-actions"><Button type="submit" disabled={disabled}>{t('approval.changes.send')}</Button>
        <Button disabled={busy} onClick={() => setEditing(false)}>{t('approval.back')}</Button></div>
    </form>}
  </Card>;
}
