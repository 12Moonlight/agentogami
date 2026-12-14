import { useEffect, useRef, useState, type ReactNode, type SyntheticEvent } from 'react';
import { createPortal } from 'react-dom';
import type { LiveTool } from '../hooks/useKernelRun';
import { useViewMode } from '../store/viewMode';
import { runOutcome } from '../runOutcome';
import { foldableSteps, foldedSteps, UNSEEN_NOTE } from './runFold';
import { AgentAvatar, useTextLevel } from '@agentogami/brand';
import { KIND_ICONS, toolKind } from './toolKinds';
import { hasMessage, translate, useLanguage, useText, type MessageKey } from '../i18n';
import { useNumber } from './hostPhrases';
import { AnswerTrace } from './AnswerTrace';
import { traceFromTools, type TraceStep } from './traceRows';
import './RunActivity.css';

// Ported from codex@a956835d codex-rs/tui/src/status_indicator_widget.rs:76
// fmt_elapsed_compact. Durations are presentation only, never budget authority.
export function elapsed(seconds: number, language = 'en'): string {
  const total = Math.max(0, Math.floor(seconds));
  // Two digits for seconds and minutes, in the language's own digits (Persian digits for Persian).
  const two = (value: number) => new Intl.NumberFormat(language, { minimumIntegerDigits: 2, useGrouping: false }).format(value);
  if (total < 60) return translate(language, 'run.time.s', { n: total });
  if (total < 3600) return translate(language, 'run.time.ms', { m: Math.floor(total / 60), s: two(total % 60) });
  return translate(language, 'run.time.hms', { h: Math.floor(total / 3600), m: two(Math.floor(total / 60) % 60), s: two(total % 60) });
}

// Ported from hermes-agent@0a374d167 agent/turn_summary.py:_VERB_GROUPS:30
// and apps/desktop/src/components/assistant-ui/tool/run-summary.ts:114,192.
// Product names replace Hermes tools; the verbs live in the message files (`tool.<name>.doing` / `.done`, English and Persian).
// Unknown tools (including MCP) stay generic: "Working". A raw tool name is never shown in Simple view (05.27).
function verbKey(tool: string, present: boolean): MessageKey | null {
  const key = `tool.${tool}.${present ? 'doing' : 'done'}`;
  return hasMessage(key) ? key : null;
}
/** One tool call as a plain phrase in `language` (English unless asked). */
export function toolLabelIn(language: string, tool: Pick<LiveTool, 'tool'>, present: boolean): string {
  const key = verbKey(tool.tool, present);
  return key ? translate(language, key) : translate(language, 'run.activity.working');
}
export function toolLabel(tool: LiveTool, present = tool.state === 'running'): string {
  return toolLabelIn('en', tool, present);
}
const noteKeys: Record<string, MessageKey> = { 'Run ended': 'run.tool.ended', 'Connection interrupted': 'run.tool.interrupted', 'Live update missed': 'run.tool.missed', [UNSEEN_NOTE]: 'run.tool.unseen' };

/** The pieces a run of `ingest_document` steps stored, read from each step's result preview (`"chunks": N`, `hosts/knowledge.py` projection). Undefined when
 * any of them does not say (a preview cut short, or a result with no count): a sum that leaves one out would be a wrong number. */
export function readPieces(tools: readonly Pick<LiveTool, 'result'>[]): number | undefined {
  let sum = 0;
  for (const tool of tools) {
    const found = /"chunks"\s*:\s*(\d+)/.exec(tool.result ?? '');
    if (!found) return undefined;
    sum += Number(found[1]);
  }
  return sum;
}

// NET-NEW (presentation only, owner request 2026-10-21): a pause between two steps shorter than this is not worth a line.
const THOUGHT_MS = 2000;
// NET-NEW, adapted from reference frontend/src/components/chat/WorkspaceSteps.tsx:COLLAPSED_LIMIT (3 actions while live):
// while a run works, only its latest rows are on show; our titles are short, so five.
const LIVE_ROWS = 5;
// NET-NEW (brand.md §15.3, presentation only): the avatar speaks for 1.5 s after a step starts or ends, then thinks; "done" shows 2.5 s.
const STEP_QUIET_MS = 1500;
const DONE_MS = 2500;

type Marks = { start: Map<string, number>; end: Map<string, number> };
type Row =
  | { kind: 'thought'; key: string; ms: number; live: boolean }
  | { kind: 'step'; key: string; tool: LiveTool }
  | { kind: 'group'; key: string; tools: LiveTool[] };

/** The timeline's rows, from the steps in the order the page saw them and their marks on the activity clock (ms of working
 * time, which pauses for approvals). A pause of THOUGHT_MS or more between one step's end and the next one's start is a
 * "Thought for" row; while the run works with no step running, a live "Thinking" row closes the list. Consecutive finished
 * steps with the same plain title fold into one group. Nothing here reads model text: thinking deltas are not published (02.22). */
export function timeline(tools: readonly LiveTool[], marks: Marks, now: number, live: boolean, title: (tool: LiveTool) => string): Row[] {
  const rows: Row[] = [];
  let lastEnd: number | null = null;
  let running = false; // an earlier step still runs: steps overlap, so there was no pause to show
  for (const tool of tools) {
    const start = marks.start.get(tool.tool_call_id) ?? now;
    if (lastEnd !== null && !running && start - lastEnd >= THOUGHT_MS) rows.push({ kind: 'thought', key: `thought:${tool.tool_call_id}`, ms: start - lastEnd, live: false });
    const previous = rows.at(-1);
    if (tool.state === 'done' && previous && previous.kind !== 'thought') {
      const first = previous.kind === 'step' ? previous.tool : previous.tools[0];
      if (first.state === 'done' && title(first) === title(tool)) {
        rows[rows.length - 1] = { kind: 'group', key: `group:${first.tool_call_id}`, tools: [...(previous.kind === 'step' ? [previous.tool] : previous.tools), tool] };
      } else rows.push({ kind: 'step', key: tool.tool_call_id, tool });
    } else rows.push({ kind: 'step', key: tool.tool_call_id, tool });
    const end = marks.end.get(tool.tool_call_id);
    if (tool.state === 'running' || end === undefined) running = true;
    else lastEnd = Math.max(lastEnd ?? end, end);
  }
  if (live && tools.length > 0 && !tools.some(tool => tool.state === 'running') && lastEnd !== null) {
    rows.push({ kind: 'thought', key: 'thinking', ms: Math.max(0, now - lastEnd), live: true });
  }
  return rows;
}

// Corner badge paths (16-unit box, drawn in the badge's own foreground): a check, a cross and a slash.
const BADGE_PATHS = { done: 'M4 8.5l2.6 2.6L12 5.5', failed: 'M5 5l6 6M11 5l-6 6', refused: 'M4.2 11.8l7.6-7.6' } as const;

/** The mark at the start of a row (brand.md §15.5): a 22 px round mark. A step shows the icon of its kind of work, its tone says how it
 * went, and a small corner badge repeats that for the states that ended (check, cross, slash). Running keeps the spinning ring (AI
 * motion). "Thought for" rows keep their small dot; the live "Thinking" row keeps the ring alone. Words carry the state; the mark is
 * decoration (aria-hidden). */
export function Mark({ state, tool }: { state: LiveTool['state'] | 'thought' | 'thinking'; tool?: string }) {
  if (state === 'thinking') return <span className="run-step-mark" data-mark={state} aria-hidden="true"><span className="run-spin" /></span>;
  if (state === 'thought') return <span className="run-step-mark" data-mark={state} aria-hidden="true">
    <svg viewBox="0 0 16 16" width="16" height="16"><circle cx="8" cy="8" r="2.2" fill="currentColor" /></svg></span>;
  const Icon = KIND_ICONS[toolKind(tool ?? '')];
  const badge = state === 'done' || state === 'failed' || state === 'refused' ? BADGE_PATHS[state] : null;
  return <span className="run-step-mark" data-mark={state} data-kind={toolKind(tool ?? '')} aria-hidden="true">
    {state === 'running' && <span className="run-spin" />}
    <Icon size={14} strokeWidth={1.75} aria-hidden="true" />
    {badge && <span className="run-step-badge"><svg viewBox="0 0 16 16" width="8" height="8" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
      <path d={badge} /></svg></span>}
  </span>;
}

/** A finished answer's "How it answered", as it was when its turn ended: what the console keeps for an answer once the next question
 * is asked (the live view is gone then, and a turn opened after it ended knows less). `noTools`: the page saw the run end and no tool. */
export type FinishedTrace = { steps: TraceStep[]; seconds?: number; sources?: number; noTools: boolean };

/** "How it answered" of a finished answer the console keeps (an earlier turn of the same chat), folded. */
export function KeptTrace({ trace }: { trace: FinishedTrace }) {
  const t = useText();
  return <AnswerTrace steps={trace.steps} seconds={trace.seconds} sources={trace.sources}>
    {trace.noTools && <p className="answer-trace-note">{t('conversations.calls.empty')}</p>}</AnswerTrace>;
}

/** reference frontend/src/components/chat/ToolCallCard.tsx:ToolCallCard and WorkspaceSteps.tsx (ideas, not code: reference has no
 * licence file, so nothing is copied): identity by call, a rail of one-line steps, a spinner on the running one, details shut until
 * the row is clicked, the latest steps on show while live and a summary line once the turn is over.
 * Server-redacted previews and raw tool names show only in Advanced: the one switch in the user menu (05.27).
 * `waiting` is true while an approval card is open for this run: the saved status can lag a moment behind the card (M1, e2e lane B),
 * so the line follows the card as well as the status, and the timer stops with it. */
export function RunActivity({ tools, status, connected, checking, waiting = false, headStartMs = 0, brain = false, readTotal, fold, traceSlot, sourceCount,
  noTools = false, onTrace }: {
  tools: LiveTool[]; status: string; connected: boolean; checking: boolean; waiting?: boolean;
  /** The page saw this run end and no tool call in its events (`useKernelRun`'s `noTools`): a completed answer's trace says it used none. */
  noTools?: boolean;
  /** Told the finished answer's trace once the turn has completed, so the caller can keep it under the answer after this view is gone. */
  onTrace?: (trace: FinishedTrace) => void;
  /** How many documents this run was asked to read (the brain chat knows: it sent them). With it the working line says "Reading 3 of 8". */
  readTotal?: number;
  /** The caller folded a completed turn under its reply: its trace line ("How it answered · 2 steps · 3 s · Saved") carries `saved`, the
   * "Saved" badge (the caller shows it only for a status read from the saved record, never from the stream), or null. */
  fold?: { saved: ReactNode };
  /** Design kit v2: the brain's own run (the designer) is drawn as the brain activity card, in iris; an agent's run stays neutral. */
  brain?: boolean;
  /** How old the run already was when this page first saw it (ms), so a reload does not restart the clock. */
  headStartMs?: number;
  /** Where the finished run's "How it answered" goes: under the answer (Try it). Left out, it stays here; null, the place is not ready yet.
   * One RunActivity either way, so its clock and its marks are not lost when the turn ends. */
  traceSlot?: HTMLElement | null;
  /** How many sources the finished answer cited, for its trace line. */
  sourceCount?: number;
}) {
  const { advanced } = useViewMode();
  const { language } = useLanguage();
  const t = useText();
  const number = useNumber();
  const [activeMs, setActiveMs] = useState(0);
  // The person's own open/close of the timeline wins over the automatic one (open while the run works, folded otherwise).
  const [chosen, setChosen] = useState<boolean | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [openRows, setOpenRows] = useState<ReadonlySet<string>>(() => new Set());
  const marks = useRef<Marks>({ start: new Map(), end: new Map() });
  // Marks on the activity clock, kept the first time a step is seen running and the first time it is seen finished.
  for (const tool of tools) {
    if (!marks.current.start.has(tool.tool_call_id)) marks.current.start.set(tool.tool_call_id, activeMs);
    if (tool.state !== 'running' && !marks.current.end.has(tool.tool_call_id)) marks.current.end.set(tool.tool_call_id, activeMs);
  }
  const asking = status === 'waiting_approval' || (waiting && (status === 'running' || status === 'admitted'));
  const live = !asking && (status === 'running' || status === 'admitted');
  const working = connected && !checking && live;
  // Ported with changes from Hermes .../thread/status.tsx:TurnActivityIndicator:308:
  // elapsed time and current step pause for human input; cleanup owns the timer.
  useEffect(() => {
    if (!working) return;
    let previous = Date.now();
    const timer = window.setInterval(() => {
      const now = Date.now();
      const delta = now - previous;
      previous = now;
      setActiveMs(value => value + delta);
    }, 250);
    return () => window.clearInterval(timer);
  }, [working]);
  const label = (tool: LiveTool, present: boolean) => toolLabelIn(language, tool, present);
  const plain = (tool: LiveTool) => label(tool, tool.state === 'running' || tool.state === 'refused');
  const current = [...tools].reverse().find(tool => tool.state === 'running');
  const groups = new Map<string, number>();
  // Several documents read: "Reading 3 of 8" while it goes, "Read 8 documents (96 pieces)" once they are done, never "Read your document (8 times)".
  const reads = tools.filter(tool => tool.tool === 'ingest_document');
  const readsDone = reads.filter(tool => tool.state === 'done');
  const readText = (list: readonly LiveTool[]) => {
    const pieces = readPieces(list);
    return pieces === undefined ? t('run.read.done', { n: number(list.length) }) : t('run.read.donePieces', { n: number(list.length), pieces: number(pieces) });
  };
  const several = reads.length > 1 || (readTotal ?? 0) > 1;
  const readingLine = () => {
    const at = reads.filter(tool => tool.state !== 'running').length + 1;
    return readTotal !== undefined && readTotal > 1 ? t('run.read.progress', { n: number(Math.min(at, readTotal)), total: number(readTotal) }) : t('run.read.progressOpen', { n: number(at) });
  };
  // A step still running reads in the present tense here too ("Ran a script" above a spinner was not true yet).
  for (const tool of tools) if (tool.state !== 'refused') {
    if (tool.tool === 'ingest_document' && tool.state === 'done' && readsDone.length > 1) continue;
    const text = label(tool, tool.state === 'running'); groups.set(text, (groups.get(text) ?? 0) + 1);
  }
  if (readsDone.length > 1) groups.set(readText(readsDone), 1);
  const refusedCount = tools.filter(tool => tool.state === 'refused').length;
  // A run whose every step was refused still says so (an empty summary line was a bare chevron).
  if (groups.size === 0 && refusedCount > 0) groups.set(t('run.tool.refused'), refusedCount);
  const summary = [...groups].map(([text, count]) => count > 1 ? t('run.tool.times', { label: text, n: count }) : text).join(t('run.listSep'));
  const line = asking ? t('run.activity.waiting') : working ? (current ? (current.tool === 'ingest_document' && several ? readingLine() : label(current, true)) : t('run.activity.working'))
    : checking ? t('run.activity.checking')
    // N5: a turn that has ended says so ("Activity paused · 12s" under a finished answer was wrong); paused is for a live run that is not working.
    : runOutcome(status).terminal ? t(status === 'completed' ? 'run.activity.finished' : 'run.activity.ended') : t('run.activity.paused');
  const mode = asking ? 'waiting' : working ? 'working' : runOutcome(status).terminal ? 'ended' : 'paused';
  // Brand §15.3: the brain's avatar thinks while it works, speaks (the wave) while steps stream in, and shows done once at the end.
  const { levelRef, bump } = useTextLevel();
  const [streaming, setStreaming] = useState(false);
  const [celebrating, setCelebrating] = useState(false);
  const stepSignature = tools.map(item => `${item.tool_call_id}:${item.state}`).join(',');
  const wasWorking = useRef(false);
  const lastSignature = useRef('');
  useEffect(() => {
    // Only a new or changed step makes the brain "speak"; a run starting or resuming with no step event stays "thinking" (review finding 3).
    if (!brain || !working || !stepSignature || stepSignature === lastSignature.current) return;
    lastSignature.current = stepSignature;
    bump();
    setStreaming(true);
    const timer = window.setTimeout(() => setStreaming(false), STEP_QUIET_MS);
    return () => window.clearTimeout(timer);
  }, [brain, working, stepSignature, bump]);
  useEffect(() => {
    if (!brain) return;
    if (working) { wasWorking.current = true; setCelebrating(false); return; }
    if (status !== 'completed' || !wasWorking.current) return;
    wasWorking.current = false;
    setStreaming(false);
    setCelebrating(true);
    const timer = window.setTimeout(() => setCelebrating(false), DONE_MS);
    return () => window.clearTimeout(timer);
  }, [brain, working, status]);
  const avatarState = celebrating ? 'done' : working ? (streaming ? 'speaking' : 'thinking') : 'idle';
  // The finished trace: the working time this page saw (a time it never saw, a turn opened after it ended, is left out rather than shown
  // as 0); "used no tools" only for a completed run whose end and every tool record the page saw.
  const seenMs = activeMs + headStartMs;
  const traceTime = seenMs >= 1000 ? seenMs / 1000 : undefined;
  const none = noTools && tools.length === 0 && status === 'completed';
  const finished = mode === 'ended' && status === 'completed';
  const report = useRef(onTrace); report.current = onTrace;
  useEffect(() => {
    if (!finished || !report.current) return;
    report.current({ steps: traceFromTools(foldedSteps(tools), { marks: marks.current, endMs: activeMs, answered: true }), seconds: traceTime,
      sources: sourceCount, noTools: none });
  }, [finished, tools, traceTime, sourceCount, none]);
  const rows = timeline(tools, marks.current, activeMs, working, tool => label(tool, false));
  // The count names steps, not the "Thought for" rows between them; when only thoughts would be hidden nothing is cut.
  const hiddenSteps = rows.slice(0, Math.max(0, rows.length - LIVE_ROWS)).filter(item => item.kind !== 'thought').length;
  const limited = live && !showAll && hiddenSteps > 0;
  const shown = limited ? rows.slice(-LIVE_ROWS) : rows;
  const open = chosen ?? live;
  const toggleRow = (key: string) => setOpenRows(old => { const next = new Set(old); if (!next.delete(key)) next.add(key); return next; });
  const onToggle = (event: SyntheticEvent<HTMLDetailsElement>) => { if (event.currentTarget.open !== open) setChosen(event.currentTarget.open); };

  const meta = (tool: LiveTool) => {
    const word = tool.state === 'running' ? t('run.tool.inProgress') : tool.state === 'failed' ? t('run.tool.failed') : tool.state === 'done' ? t('run.tool.done')
      : tool.state === 'refused' ? t('run.tool.refused') : tool.note && noteKeys[tool.note] ? t(noteKeys[tool.note]) : tool.note;
    // "·" reads as the digit zero between Persian digits: the separator comes from the message files.
    const time = tool.duration !== undefined ? `${t('run.sep')}${elapsed(tool.duration, language)}` : tool.state === 'running'
      ? `${t('run.sep')}${elapsed((activeMs - (marks.current.start.get(tool.tool_call_id) ?? activeMs)) / 1000, language)}` : '';
    return <span className="run-step-meta">{word}{time}</span>;
  };
  const step = (tool: LiveTool) => {
    const details = advanced && Boolean(tool.input || tool.result);
    const expanded = openRows.has(tool.tool_call_id);
    return <li key={tool.tool_call_id} className="run-step" data-state={tool.state}>
      <Mark state={tool.state} tool={tool.tool} />
      <div className="run-step-body">
        <div className="run-step-head">
          {advanced ? <p className="run-step-title"><code dir="ltr" translate="no">{tool.tool}</code></p> : <p className="run-step-title">{plain(tool)}</p>}
          {meta(tool)}
          {details && <button type="button" className="run-step-more" aria-expanded={expanded} onClick={() => toggleRow(tool.tool_call_id)}>{t('run.step.details')}</button>}
        </div>
        {/* The redacted 40-character input is one line, like a command line; the result waits for Details. */}
        {advanced && tool.input && <p className="run-step-input" dir="auto">{tool.input}</p>}
        {tool.state === 'refused' && <p className="run-step-note">{t('run.tool.refusedNote')}</p>}
        {advanced && tool.state === 'refused' && tool.reason && <p className="run-step-input" dir="auto">{tool.reason}</p>}
        {details && expanded && <div className="run-step-details">
          <span>{t('run.step.input')}</span><pre aria-label={t('run.step.inputPreview')} dir="auto">{tool.input || t('run.step.none')}</pre>
          {tool.result !== undefined && <><span>{t('run.step.result')}</span><pre aria-label={t('run.step.resultPreview')} dir="auto">{tool.result || t('run.step.none')}</pre></>}
        </div>}
      </div>
    </li>;
  };
  const row = (item: Row) => {
    if (item.kind === 'step') return step(item.tool);
    if (item.kind === 'thought') return <li key={item.key} className="run-step run-step--thought" data-state={item.live ? 'thinking' : 'thought'}>
      <Mark state={item.live ? 'thinking' : 'thought'} />
      <div className="run-step-body"><div className="run-step-head">
        <p className="run-step-title">{item.live ? t('run.step.thinking') : t('run.step.thought', { time: elapsed(item.ms / 1000, language) })}</p>
        {item.live && <span className="run-step-meta">{elapsed(item.ms / 1000, language)}</span>}
      </div></div></li>;
    const expanded = openRows.has(item.key);
    const seconds = item.tools.reduce((sum, tool) => sum + (tool.duration ?? 0), 0);
    return <li key={item.key} className="run-step run-step--group" data-state="done">
      <Mark state="done" tool={item.tools[0].tool} />
      <div className="run-step-body">
        <div className="run-step-head">
          <button type="button" className="run-step-title run-step-toggle" aria-expanded={expanded} onClick={() => toggleRow(item.key)}>
            {item.tools[0].tool === 'ingest_document' ? readText(item.tools) : t('run.tool.times', { label: label(item.tools[0], false), n: item.tools.length })}</button>
          <span className="run-step-meta">{t('run.tool.done')}{t('run.sep')}{elapsed(seconds, language)}</span>
        </div>
        {expanded && <ol className="run-step-children">{item.tools.map(step)}</ol>}
      </div>
    </li>;
  };
  if (mode === 'ended') {
    // A finished turn is "How it answered" (AnswerTrace), the same trace as Try it and User chats: one line that opens to its numbered
    // steps. A completed turn's closed steps read "outcome not shown" (never done); a turn that ended otherwise keeps "Run ended".
    // A failed, refused or cut-off step is never folded away: such a trace starts open (the one rule is `foldableSteps`, shared with Studio).
    // The time is the working time this page saw; a time it never saw (a turn opened after it ended) is left out rather than shown as 0.
    const trace = <AnswerTrace steps={traceFromTools(status === 'completed' ? foldedSteps(tools) : tools, { marks: marks.current, endMs: activeMs, answered: status === 'completed' })}
      seconds={traceTime} sources={sourceCount} advanced={advanced} extra={fold?.saved ?? undefined}
      defaultOpen={!foldableSteps(tools, status)}>{none && <p className="answer-trace-note">{t('conversations.calls.empty')}</p>}</AnswerTrace>;
    const done = brain && celebrating
      ? <p className="run-activity-now"><span className="run-avatar" aria-hidden="true"><AgentAvatar size={32} label="" state="done" levelRef={levelRef} /></span>
        <span>{t('run.activity.finished')}</span></p> : null;
    const body = <div className={`run-activity run-activity--trace${fold ? ' run-activity--folded' : ''}`} data-mode="ended" data-brain={brain || undefined} role="group" aria-label="Run summary">{done}{trace}</div>;
    if (traceSlot === undefined) return body;
    return traceSlot ? createPortal(body, traceSlot) : null;
  }
  return <div className="run-activity" data-mode={mode} data-brain={brain || undefined}>
    {/* The one live region: a screen reader hears the step change, not the timer's tick (aria-hidden). */}
    <p aria-label="Run activity" role="status" className="run-activity-now">{brain
      ? <span className="run-avatar" aria-hidden="true"><AgentAvatar size={32} label="" state={avatarState} levelRef={levelRef} /></span>
      : <span className="run-now-mark" aria-hidden="true" />}
      <span>{line}</span><span aria-hidden="true" className="run-now-time">{t('run.sep')}{elapsed((activeMs + headStartMs) / 1000, language)}</span></p>
    {tools.length > 0 && <details className="run-activity-details" open={open} onToggle={onToggle}>
      {/* While the list is open the summary repeats nothing (the step was named in the working line, here and in its row):
          the count and the chevron stay; the words come back when the list is folded. */}
      <summary>{!open && <span className="run-activity-summary">{summary}</span>}
        <span className="run-activity-count">{t(tools.length === 1 ? 'run.timeline.step' : 'run.timeline.steps', { n: tools.length })}</span></summary>
      {limited && <button type="button" className="run-activity-earlier" onClick={() => setShowAll(true)}>
        {t(hiddenSteps === 1 ? 'run.timeline.earlierOne' : 'run.timeline.earlier', { n: hiddenSteps })}</button>}
      <ol aria-label="Tool activity" className="run-timeline">{shown.map(row)}</ol>
    </details>}
  </div>;
}
