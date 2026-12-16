import { useId, useState, type ReactNode } from 'react';
import { Lightbulb, MessageSquareText } from 'lucide-react';
import { readableSourceTitle } from '../chat/sourceTitle';
import { hasMessage, useLanguage, useText, type MessageKey } from '../i18n';
import { KIND_ICONS, type Kind } from './toolKinds';
import { expandable, stepCount, storedPieces, traceSeconds, type TraceState, type TraceStep } from './traceRows';
import './AnswerTrace.css';

/** "How it answered": the one trace under an agent's answer inside Studio (Try it, User chats, the designer's own finished turns).
 * Folded it is one line: "How it answered · 4 steps · 6.2 s · 2 sources". Open, a numbered list of the steps in order; a step with
 * something to show is a real button that opens "Sent" and "Came back". Every text a step carries was redacted by the host before it
 * reached the page and is set here as a text child (never as HTML), so markup or an instruction in another system's answer is shown as
 * characters and never acted on. Raw tool names show only in Advanced (05.27). The public chat page never uses this: visitors do not
 * see tool internals. */

type Say = ReturnType<typeof useText>;
const noteKeys: Record<string, MessageKey> = { 'Run ended': 'run.tool.ended', 'Connection interrupted': 'run.tool.interrupted',
  'Live update missed': 'run.tool.missed', 'Outcome not shown': 'run.tool.unseen' };
const stateKeys: Record<TraceState, MessageKey> = { done: 'run.tool.done', failed: 'run.tool.failed', waiting: 'run.activity.waiting',
  skipped: 'run.tool.refused', running: 'conversations.calls.outcome.running', unknown: 'run.tool.unseen' };
// Corner badge paths (16-unit box, drawn in the badge's own foreground): a check, a cross, a slash and a pause.
const BADGES: Partial<Record<TraceState, string>> = { done: 'M4 8.5l2.6 2.6L12 5.5', failed: 'M5 5l6 6M11 5l-6 6', skipped: 'M4.2 11.8l7.6-7.6',
  waiting: 'M6 4.5v7M10 4.5v7' };

/** A duration as people read it: "6.2 s" under a minute, "2m 33s" above, in the language's own digits. */
function useTime(): (seconds: number) => string {
  const t = useText();
  const { language } = useLanguage();
  return seconds => {
    if (seconds < 60) return t('trace.seconds', { s: new Intl.NumberFormat(language, { maximumFractionDigits: 1, useGrouping: false }).format(Math.max(0, seconds)) });
    const total = Math.floor(seconds);
    const two = (value: number) => new Intl.NumberFormat(language, { minimumIntegerDigits: 2, useGrouping: false }).format(value);
    if (total < 3600) return t('run.time.ms', { m: Math.floor(total / 60), s: two(total % 60) });
    return t('run.time.hms', { h: Math.floor(total / 3600), m: two(Math.floor(total / 60) % 60), s: two(total % 60) });
  };
}

/** The plain title of a row: the tool's own words (`tool.<name>.done`, or `.doing` for a step that never ran), else "Used a tool". */
function title(t: Say, step: TraceStep, time: (seconds: number) => string): string {
  if (step.kind === 'thought') return t('run.step.thought', { time: time(step.seconds ?? 0) });
  if (step.kind === 'answer') return t('trace.answer');
  const present = step.state === 'skipped' || step.state === 'waiting' || step.state === 'running';
  const key = `tool.${step.tool ?? ''}.${present ? 'doing' : 'done'}`;
  const words = hasMessage(key) ? t(key) : t(present ? 'trace.toolNow' : 'trace.tool');
  if (!step.steps) return words;
  // Several documents read: "Read 8 documents (96 pieces)", never "Read your document (8 times)".
  if (step.tool === 'ingest_document') {
    const pieces = storedPieces(step.steps);
    return pieces === undefined ? t('run.read.done', { n: step.steps.length }) : t('run.read.donePieces', { n: step.steps.length, pieces });
  }
  return t('run.tool.times', { label: words, n: step.steps.length });
}

function Mark({ step }: { step: TraceStep }) {
  const Icon = step.kind === 'thought' ? Lightbulb : step.kind === 'answer' ? MessageSquareText : KIND_ICONS[step.kind as Kind];
  const badge = step.kind === 'thought' || step.kind === 'answer' ? undefined : BADGES[step.state];
  return <span className="answer-trace-mark" aria-hidden="true">
    <Icon size={14} strokeWidth={1.75} aria-hidden="true" />
    {badge && <span className="answer-trace-badge"><svg viewBox="0 0 16 16" width="8" height="8" fill="none" stroke="currentColor" strokeWidth="2.6"
      strokeLinecap="round" strokeLinejoin="round"><path d={badge} /></svg></span>}
  </span>;
}

/** What one step opens to. Only what the host already sent, redacted, and only the parts it has: no empty "Came back" block. */
export function StepDetails({ step, advanced = false }: { step: TraceStep; advanced?: boolean }) {
  const t = useText();
  if (step.steps) return <ol className="answer-trace-steps answer-trace-children">
    {step.steps.map((member, index) => <TraceRow key={member.key} step={member} number={index + 1} advanced={advanced} />)}</ol>;
  const call = step.call;
  return <div className="answer-trace-details">
    {advanced && step.tool && <p className="answer-trace-tool"><code dir="ltr" translate="no">{step.tool}</code></p>}
    {step.state === 'skipped' && !call && <p className="answer-trace-note">{t('run.tool.refusedNote')}</p>}
    {advanced && step.reason && <p className="answer-trace-note" dir="auto">{step.reason}</p>}
    {call?.reason && <p className="answer-trace-note bidi-auto" dir="auto">{t('conversations.calls.reason', { reason: call.reason })}</p>}
    {step.note && <p className="answer-trace-note">{noteKeys[step.note] ? t(noteKeys[step.note]) : step.note}</p>}
    {call?.code && <p className="answer-trace-note"><code dir="ltr">{t('conversations.calls.code', { code: call.code })}</code></p>}
    {step.sent && <div className="answer-trace-block">
      <p className="answer-trace-label">{t('trace.sent')}</p>
      <pre dir="auto" aria-label={t('trace.sent')}><code>{step.sent}</code></pre>
      {call?.headers && <p className="answer-trace-note">{t('conversations.calls.headers', { names: call.headers.join(', ') })}</p>}
    </div>}
    {typeof call?.status === 'number' && <p className="answer-trace-note">{t('conversations.calls.status', { status: call.status })}</p>}
    {step.back && <div className="answer-trace-block">
      <p className="answer-trace-label">{t('trace.back')}</p>
      <pre dir="auto" aria-label={t('trace.back')}><code>{step.back}</code></pre>
      {step.untrusted && <p className="answer-trace-note">{t('conversations.calls.responseNote')}{call?.cut && <> {t('conversations.calls.responseCut')}</>}</p>}
    </div>}
  </div>;
}

function TraceRow({ step, number, advanced }: { step: TraceStep; number?: number; advanced: boolean }) {
  const t = useText();
  const time = useTime();
  const id = useId();
  const [open, setOpen] = useState(false);
  const words = title(t, step, time);
  const pause = step.kind === 'thought' || step.kind === 'answer';
  const inside = <>
    <span className="answer-trace-number" aria-hidden="true">{number ?? ''}</span>
    <Mark step={step} />
    <span className="answer-trace-text">
      <span className="answer-trace-title">{words}</span>
      {step.detail && <span className="answer-trace-detail" dir="auto">{step.detail}</span>}
    </span>
    <span className="answer-trace-meta">
      {!pause && <span className="answer-trace-state">{step.state === 'unknown' && step.note && noteKeys[step.note] ? t(noteKeys[step.note]) : t(stateKeys[step.state])}</span>}
      {step.seconds !== undefined && !(step.kind === 'thought') && <span className="answer-trace-time">{time(step.seconds)}</span>}
    </span>
  </>;
  const opens = expandable(step, advanced);
  return <li className="answer-trace-step" data-state={step.state} data-kind={step.kind}>
    {opens ? <button type="button" className="answer-trace-row" aria-expanded={open} aria-controls={id} onClick={() => setOpen(value => !value)}>{inside}</button>
      : <div className="answer-trace-row">{inside}</div>}
    {opens && open && <div id={id} className="answer-trace-open"><StepDetails step={step} advanced={advanced} /></div>}
  </li>;
}

type Source = { readonly title: string; readonly url: string | null };
/** Where an answer came from, as small chips under it: a page is a link only for an http(s) address, a document is its readable name
 * (the full name stays in the title). Well-formed sources only, at most eight (the served chat's limit). */
export function SourceChips({ sources, label }: { sources: readonly Source[] | null | undefined; label?: string }) {
  const t = useText();
  const shown = (sources ?? []).filter(each => !!each && typeof each.title === 'string' && (each.url === null || typeof each.url === 'string')
    && (each.title !== '' || !!each.url)).slice(0, 8);
  if (shown.length === 0) return null;
  const name = label ?? t('console.sources');
  return <div className="answer-sources">
    <p className="answer-sources-title">{name}</p>
    <ul className="answer-sources-list" aria-label={name}>{shown.map((source, index) => {
      const words = source.title ? readableSourceTitle(source) : source.url ?? '';
      return <li key={`${index}:${source.url ?? source.title}`} className="answer-source">
        {source.url && /^https?:\/\//i.test(source.url)
          ? <a href={source.url} target="_blank" rel="noopener noreferrer" dir="auto" title={source.title || source.url}>{words}</a>
          : <span dir="auto" title={source.title}>{words}</span>}
      </li>;
    })}</ul>
  </div>;
}

/** `steps` undefined: not read yet (User chats reads the calls when the trace is opened); `seconds` undefined: the time is the steps'
 * own sum, or left out when none is known. `extra` joins the folded line (the designer's "Saved" badge); `children` sit at the top of the
 * open panel (a loading line, a note). */
export function AnswerTrace({ steps, seconds, sources, defaultOpen = false, advanced = false, extra, children, onToggle }: {
  steps: readonly TraceStep[] | undefined; seconds?: number; sources?: number | readonly Source[] | null; defaultOpen?: boolean; advanced?: boolean;
  extra?: ReactNode; children?: ReactNode; onToggle?: (open: boolean) => void;
}) {
  const t = useText();
  const time = useTime();
  const id = useId();
  const [open, setOpen] = useState(defaultOpen);
  // The steps unfold one by one only when the person opens the panel (a panel that starts open, or a reload, shows them at once).
  const [unfold, setUnfold] = useState(false);
  const count = steps ? stepCount(steps) : 0;
  const total = seconds ?? (steps ? traceSeconds(steps) : undefined);
  const sourceCount = typeof sources === 'number' ? sources : sources?.length ?? 0;
  const parts: ReactNode[] = [<span key="title" className="answer-trace-name">{t('trace.title')}</span>];
  if (count > 0) parts.push(t('trace.steps', { n: count }));
  if (total !== undefined && total > 0) parts.push(time(total));
  if (sourceCount > 0) parts.push(t('trace.sources', { n: sourceCount }));
  if (extra) parts.push(extra);
  const line = parts.map((part, index) => <span key={index} className="answer-trace-part">
    {index > 0 && <>{' '}<span aria-hidden="true" className="answer-trace-sep">{t('run.sep').trim()}</span>{' '}</>}{part}</span>);
  const opens = steps === undefined || steps.length > 0 || Boolean(children);
  // Nothing known about how it answered (a finished turn opened after it ended): no line made up, only what the caller adds ("Saved").
  if (!opens && sourceCount === 0 && !(total !== undefined && total > 0))
    return extra ? <div className="answer-trace"><p className="answer-trace-summary">{extra}</p></div> : null;
  const toggle = () => { const next = !open; setOpen(next); setUnfold(next); onToggle?.(next); };
  return <div className="answer-trace" data-open={open || undefined}>
    {opens ? <button type="button" className="answer-trace-summary" aria-expanded={open} aria-controls={id} onClick={toggle}>{line}</button>
      : <p className="answer-trace-summary">{line}</p>}
    {opens && open && <div id={id} className="answer-trace-panel" data-unfold={unfold || undefined}>
      {children}
      {steps && steps.length > 0 && <ol className="answer-trace-steps" aria-label={t('trace.list')}>
        {numbered(steps).map(([step, number]) => <TraceRow key={step.key} step={step} number={number} advanced={advanced} />)}</ol>}
    </div>}
  </div>;
}

/** Steps get numbers in order; a thought or the writing of the answer sits between them without one. */
function numbered(steps: readonly TraceStep[]): [TraceStep, number | undefined][] {
  let at = 0;
  return steps.map(step => [step, step.kind === 'thought' || step.kind === 'answer' ? undefined : ++at]);
}
