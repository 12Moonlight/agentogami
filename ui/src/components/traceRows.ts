import type { CallOut } from '../api/generated';
import type { LiveTool } from '../hooks/useKernelRun';
import { toolKind, type Kind } from './toolKinds';

/** "How it answered": the rows of one answer's trace, built from what Studio already receives, with no words in them (the component
 * names them in the person's language). Two sources feed it: the run's live steps (`LiveTool`, Try it and the designer) and a
 * conversation's saved calls (`CallOut`, User chats). Every text here was redacted by the host before it reached the page; the
 * component shows it as text children only. Durations are presentation only, never budget authority. */
export type TraceKind = Kind | 'thought' | 'answer';
/** done; failed; waiting for an approval; skipped (refused, it did not run); running; unknown (the page never saw its end). */
export type TraceState = 'done' | 'failed' | 'waiting' | 'skipped' | 'running' | 'unknown';
export type TraceStep = {
  key: string;
  kind: TraceKind;
  state: TraceState;
  /** The tool's own name: the component turns it into plain words, and shows it as it is only in Advanced. */
  tool?: string;
  seconds?: number;
  /** One line under the title: the query, the page or file, else the tool's plain name. */
  detail?: string;
  /** "Sent": the input preview (live) or the request as the connector sent it, no secret in it (a conversation). */
  sent?: string;
  /** "Came back": the result preview or the excerpt of the other system's answer. Undefined when nothing was kept. */
  back?: string;
  /** `back` came from another system: the component says it is data, never instructions. */
  untrusted?: boolean;
  /** A fixed note of the page for a step whose end it never saw ("Run ended", "Outcome not shown"). */
  note?: string;
  /** Why a refused step did not run: the fixed sentence the model was given (shown in Advanced, as today). */
  reason?: string;
  /** What a conversation's call adds: its fixed code, why it did not run, the header names it sent, the status that came back, and
   * whether the answer was cut. Shown in both views, as "What the agent did" showed them. */
  call?: { code?: string; reason?: string; headers?: readonly string[]; status?: number; cut?: boolean };
  /** A group: the same tool finished several times in a row. */
  steps?: TraceStep[];
};
export type TraceMarks = { start: ReadonlyMap<string, number>; end: ReadonlyMap<string, number> };

// NET-NEW (presentation only, owner request 2026-10-21, the same value as RunActivity's timeline): a pause between two steps shorter
// than this is not worth a row.
export const THOUGHT_MS = 2000;

/** `get_order_status` reads "get order status": a tool with no words of its own is named plainly, never left blank. */
export function plainName(tool: string): string {
  return tool.replace(/[_.:/-]+/g, ' ').replace(/\s+/g, ' ').trim();
}
const firstLine = (value: string | undefined): string | undefined => {
  const line = value?.split('\n').find(part => part.trim() !== '')?.trim();
  return line ? line : undefined;
};
const kindOf = (tool: string): Kind => toolKind(tool);

const liveStates: Record<LiveTool['state'], TraceState> = { done: 'done', failed: 'failed', refused: 'skipped', closed: 'unknown', running: 'running' };

/** One row per step in the order the page saw them. With the page's clock (`marks`, ms of working time), a pause of THOUGHT_MS or more
 * between one step's end and the next one's start is a thought row, and for an answered run the time from the last step's end to the
 * run's end (`endMs`) is the writing of the answer. Without the clock (a turn the page did not watch) there are neither. */
export function traceFromTools(tools: readonly LiveTool[], { marks, waiting = false, endMs, answered = false }:
  { marks?: TraceMarks; waiting?: boolean; endMs?: number; answered?: boolean }): TraceStep[] {
  const rows: TraceStep[] = [];
  let lastEnd: number | null = null;
  let overlapping = false;   // an earlier step still ran when this one started: there was no pause to show
  for (const tool of tools) {
    const start = marks?.start.get(tool.tool_call_id);
    if (marks && start !== undefined && lastEnd !== null && !overlapping && start - lastEnd >= THOUGHT_MS)
      rows.push({ key: `thought:${tool.tool_call_id}`, kind: 'thought', state: 'done', seconds: (start - lastEnd) / 1000 });
    const kind = kindOf(tool.tool);
    const state = tool.state === 'running' && waiting ? 'waiting' : liveStates[tool.state];
    rows.push(group(rows, {
      key: tool.tool_call_id, kind, state, tool: tool.tool, seconds: tool.duration,
      detail: firstLine(tool.input) ?? (kind === 'other' ? plainName(tool.tool) : undefined),
      sent: tool.input || undefined, back: tool.result || undefined,
      note: tool.state === 'closed' ? tool.note : undefined, reason: tool.state === 'refused' ? tool.reason : undefined,
    }));
    const end = marks?.end.get(tool.tool_call_id);
    if (tool.state === 'running' || end === undefined) overlapping = true;
    else lastEnd = Math.max(lastEnd ?? end, end);
  }
  if (marks && answered && endMs !== undefined && lastEnd !== null && !overlapping && endMs - lastEnd >= THOUGHT_MS)
    rows.push({ key: 'answer', kind: 'answer', state: 'done', seconds: (endMs - lastEnd) / 1000 });
  return rows;
}

/** The row to push for `step`: the step itself, or, when it and the row before it are finished calls of the same tool with no thought
 * between, the group of both (the row before is taken off the list). */
function group(rows: TraceStep[], step: TraceStep): TraceStep {
  const previous = rows.at(-1);
  if (step.state !== 'done' || !previous || previous.state !== 'done' || previous.kind === 'thought' || previous.kind === 'answer' || previous.tool !== step.tool) return step;
  const members = previous.steps ?? [previous];
  rows.pop();
  const known = [...members, step].filter(member => member.seconds !== undefined);
  return { key: `group:${members[0].key}`, kind: step.kind, state: 'done', tool: step.tool, steps: [...members, step],
    seconds: known.length ? known.reduce((sum, member) => sum + (member.seconds ?? 0), 0) : undefined };
}

// The same order of argument names the engine uses for its live preview (kernel/dispatch/live.py:_FALLBACK_PREVIEW_KEYS), and the page.
const PRIMARY = ['query', 'text', 'command', 'path', 'name', 'prompt', 'code', 'goal', 'url', 'question'];
function primaryArgument(json: string | undefined): string | undefined {
  if (!json) return undefined;
  try {
    const value: unknown = JSON.parse(json);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const record = value as Record<string, unknown>;
    const key = PRIMARY.find(name => typeof record[name] === 'string' || typeof record[name] === 'number');
    return key ? firstLine(String(record[key])) : undefined;
  } catch { return undefined; }
}

const callStates: Record<CallOut['outcome'], TraceState> = { ok: 'done', refused: 'skipped', failed: 'failed', waiting: 'waiting', running: 'running' };
/** A code that only repeats its outcome is not printed beside the outcome's words ("Waiting for approval", never "awaiting_approval" too). */
const saidByOutcome: Partial<Record<CallOut['outcome'], string>> = { waiting: 'awaiting_approval' };

/** One row per saved call of a conversation's answer, in the host's order. The request is the one the connector sent (the host keeps
 * no secret in it); what came back is the other system's text, marked untrusted. */
export function traceFromCalls(calls: readonly CallOut[]): TraceStep[] {
  const rows: TraceStep[] = [];
  calls.forEach((call, index) => {
    const request = call.request;
    const query = request && request.query.length > 0 ? '?' + request.query.map(([name, value]) => `${name}=${value}`).join('&') : '';
    const sent = request ? `${request.method} ${request.host}${request.path}${query}${request.body ? `\n\n${request.body}` : ''}`
      : call.arguments && call.arguments !== '{}' ? call.arguments : undefined;
    const kind = kindOf(call.tool);
    const extra = {
      ...(call.code && call.code !== saidByOutcome[call.outcome] ? { code: call.code } : {}),
      ...(call.reason ? { reason: call.reason } : {}),
      ...(request && request.headers.length > 0 ? { headers: request.headers } : {}),
      ...(typeof call.response_status === 'number' ? { status: call.response_status } : {}),
      ...(call.response_truncated ? { cut: true } : {}),
    };
    rows.push(group(rows, {
      key: `${index}:${call.tool_call_id}`, kind, state: callStates[call.outcome], tool: call.tool,
      seconds: typeof call.duration_s === 'number' ? call.duration_s : undefined,
      detail: primaryArgument(call.arguments) ?? (request ? `${request.host}${request.path}` : plainName(call.tool)),
      sent, back: call.untrusted_response || undefined, untrusted: true,
      ...(Object.keys(extra).length > 0 ? { call: extra } : {}),
    }));
  });
  return rows;
}

/** The pieces a group of `ingest_document` steps stored, read from each step's result preview (`"chunks": N`, `hosts/knowledge.py` projection).
 * Undefined when any of them does not say (a preview cut short): a sum that leaves one out would be a wrong number. */
export function storedPieces(steps: readonly TraceStep[]): number | undefined {
  let sum = 0;
  for (const step of steps) {
    const found = /"chunks"\s*:\s*(\d+)/.exec(step.back ?? '');
    if (!found) return undefined;
    sum += Number(found[1]);
  }
  return sum;
}

/** How many steps the trace names: a group counts each of its steps; thought and writing rows are not steps. */
export function stepCount(rows: readonly TraceStep[]): number {
  return rows.reduce((sum, row) => sum + (row.kind === 'thought' || row.kind === 'answer' ? 0 : row.steps?.length ?? 1), 0);
}
/** The time the rows account for together, or undefined when no row knows its time (a time never seen is left out, not shown as 0). */
export function traceSeconds(rows: readonly TraceStep[]): number | undefined {
  const known = rows.filter(row => row.seconds !== undefined);
  return known.length ? Math.round(known.reduce((sum, row) => sum + (row.seconds ?? 0), 0) * 1000) / 1000 : undefined;
}
/** A row opens only when it has something to show; the rest are plain rows, not buttons that open nothing. */
export function expandable(step: TraceStep, advanced: boolean): boolean {
  return Boolean(step.steps?.length || step.sent || step.back || step.call || step.note || step.state === 'skipped' || (advanced && step.tool));
}
