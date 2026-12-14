import { useEffect, useRef, useState } from 'react';
import { kernelRunClient, runEventSource } from '../api/kernelRunClient';
import type { Event as RunEvent, EventType, WorkspaceRunResult as RunResult, ToolCompleted, ToolStarted } from '../api/generated';
import { runOutcome } from '../runOutcome';
import { withoutNote } from '../components/liveText';

/** One step of a run as the page saw it. `preview` is the latest server-redacted preview (the input's, then the result's);
 * `input` and `result` keep the two apart for the timeline's on-demand details (Advanced only). A `refused` step comes
 * from the durable `tool.denied` event (02.73): the call never ran, and `reason` is the fixed sentence the model was given. */
export type LiveTool = ToolStarted & { state: 'running' | 'done' | 'failed' | 'closed' | 'refused'; duration?: number; note?: string; started: number;
  input?: string; result?: string; reason?: string };
// `textBreak`: a tool started after some text, so the model's next answer text is a new paragraph (each model answer is its own
// text part in the saved transcript; live, they arrive as one stream of deltas and would otherwise run together with no space)
// `replyFrom`: where in `text` the reply now streaming began, so a working note that names the tool it calls leaves the live card
// when that tool starts (`withoutNote`), as it leaves the saved conversation
type RunView = { result: RunResult | null; text: string; textBreak?: boolean; replyFrom?: number; tools: LiveTool[]; loading: boolean;
  error: string; connection: 'connecting' | 'open' | 'lost' | 'closed'; checking: boolean; stopping: boolean;
  /** The class name the host gave for a failed run (`run.failed`'s `error`; never a message). Only known while this page saw the event. */
  failure: string | null;
  /** the fixed reason code of a failed run (`run.failed`'s `reason`, or the result's `failure_reason` when the page opened
   * after the run ended), e.g. `provider_auth`; null when none was given. */
  failureReason: string | null;
  /** How old the run was (ms) when this page first saw an event of it: its own `ts`, not the page load. 0 until an event arrives. */
  headStartMs: number;
  /** True only when this page's event stream carried the run to its end and held no record of a tool call (`toolRecords`): the stream
   * replays the durable events from the start, and every call leaves one of them, so the run used no tools. False when the page did
   * not see the end (a turn opened after it ended): then nothing is known. */
  noTools: boolean };
const initial = (): RunView => ({ result: null, text: '', tools: [], loading: true, error: '', connection: 'connecting', checking: false, stopping: false, failure: null, failureReason: null, headStartMs: 0, noTools: false });
/** The durable events a tool call leaves: a read's audit, a refusal, or a write's admission and attempt. */
const toolRecords = new Set<EventType>(['tool.audited', 'tool.denied', 'operation.admitted', 'operation.attempt']);

// Names are generated EventType keys. Exhaustiveness makes a new durable event
// an explicit cursor-listener decision; live frames never advance this cursor.
const durable: Record<EventType, true> = {
  'run.admitted': true, 'run.claimed': true, 'run.interrupted': true, 'run.resume_requested': true,
  'run.cancel_requested': true, 'run.completed': true, 'run.failed': true, 'run.limit_reached': true,
  'run.cancelled': true, 'segment.started': true, 'segment.ended': true, 'attempt.admitted': true,
  'attempt.settled': true, 'budget.overrun': true, 'limit.reached': true, 'progress.notice': true,
  'tool.denied': true, 'tool.audited': true, 'artifact.stored': true, 'approval.requested': true,
  'approval.decided': true, 'operation.admitted': true, 'operation.attempt': true,
  'operation.rejected': true, 'operation.outcome': true, 'citation.emitted': true,
  'session.ended': true, 'operation.resolved': true, 'operation.late_receipt': true, 'hold.released': true,
  'attempt.unsettled': true,
};
const terminals = new Set<EventType>(['run.completed', 'run.failed', 'run.limit_reached', 'run.cancelled']);

export function useKernelRun(workspaceId: string, runId: string, resultReader = kernelRunClient.result) {
  const [view, setView] = useState<RunView>(initial);
  const actions = useRef({ refresh: () => {}, retry: () => {} });
  useEffect(() => {
    let disposed = false;
    let source: EventSource | null = null;
    let cursor = 0;
    let attempts = 0;
    let terminal = false;
    let readRevision = 0;
    let calls = 0;   // durable tool records seen on the stream (`toolRecords`)
    // The run's age when this page first saw it, less the time it waited for the person's approval before that (replayed events):
    // that wait is not work, and the live page does not count it either.
    let firstStamp: number | null = null, seenAt = 0, waitedBefore = 0, askedAt: number | null = null;
    // E02 (e2e lane A re-test): when the connection is lost for good the page used to wait for "Retry connection" even after the
    // host was back. It now asks again by itself at growing gaps (1, 2, 4 ... at most 30 s; a hidden tab waits), and a connection
    // that opens starts the gaps again. The button stays for a person who does not want to wait.
    let wait = 1000;
    let retryTimer = 0;
    const abort = new AbortController();
    setView(initial());
    const closeTools = (note: string) => setView(old => ({ ...old,
      tools: old.tools.map(tool => tool.state === 'running' ? { ...tool, state: 'closed', note } : tool) }));
    const close = () => { source?.close(); source = null; };
    const askAgain = () => {
      window.clearTimeout(retryTimer);
      if (disposed || terminal) return;
      retryTimer = window.setTimeout(() => {
        if (disposed || terminal) return;
        if (document.hidden) { askAgain(); return; }
        actions.current.retry();
      }, wait);
      wait = Math.min(wait * 2, 30_000);
    };
    // undefined means superseded/disposed; null is a current failed read.
    // Reconnect continuations must not turn an obsolete response into failure.
    async function read(): Promise<RunResult | null | undefined> {
      const revision = ++readRevision;
      try {
        const result = await resultReader(workspaceId, runId, abort.signal);
        if (disposed || revision !== readRevision) return undefined;
        if (result.run_id !== runId) throw new Error('The saved turn did not match this conversation.');
        terminal = runOutcome(result.status).terminal;
        if (terminal) { close(); closeTools('Run ended'); }
        const reason = typeof result.failure_reason === 'string' ? result.failure_reason : null;
        setView(old => ({ ...old, result, loading: false, error: '', checking: false, failureReason: reason ?? old.failureReason,
          text: terminal ? '' : old.text, stopping: !terminal && old.stopping,
          connection: terminal ? 'closed' : old.connection }));
        return result;
      } catch (reason) {
        if (disposed || revision !== readRevision) return undefined;
        setView(old => ({ ...old, loading: false, checking: false,
          error: reason instanceof Error ? reason.message : 'The saved turn could not be loaded.' }));
        return null;
      }
    }
    function connect() {
      if (disposed || terminal) return;
      close(); attempts++;
      setView(old => ({ ...old, connection: 'connecting' }));
      const current = runEventSource(runId, cursor);
      source = current;
      const active = () => !disposed && source === current;
      current.onopen = () => { if (active()) { wait = 1000; window.clearTimeout(retryTimer); setView(old => ({ ...old, connection: 'open' })); } };
      current.onerror = () => {
        if (!active()) return;
        // Ported from hermes-agent@0a374d167 apps/desktop/src/sdk/index.ts:1047:
        // two attempts total. Close native auto-retry before opening our one retry.
        close(); closeTools('Connection interrupted');
        setView(old => ({ ...old, connection: attempts < 2 ? 'connecting' : 'lost' }));
        void read().then(result => {
          if (!disposed && result && !terminal && attempts < 2) connect();
          else if (!disposed && result === null) { setView(old => ({ ...old, connection: 'lost' })); askAgain(); }
          else if (!disposed && result && !terminal) askAgain();
        });
      };
      const listen = (name: string, callback: (data: unknown, event: MessageEvent) => void) => {
        current.addEventListener(name, event => {
          if (!active()) return;
          try { callback(JSON.parse((event as MessageEvent).data), event as MessageEvent); }
          catch { /* Malformed/transient frames are not outcome evidence. */ }
        });
      };
      for (const name of Object.keys(durable) as EventType[]) listen(name, data => {
        const event = data as RunEvent;
        if (event.run_id !== runId || event.type !== name || !Number.isSafeInteger(event.seq) || event.seq <= cursor) return;
        cursor = event.seq;
        // The timer counts from the run's own start: the first event's `ts` (the stream replays from cursor zero on a reload).
        const stamp = Date.parse(event.ts);
        if (Number.isFinite(stamp)) {
          if (firstStamp === null) { firstStamp = stamp; seenAt = Date.now(); }
          // An approval asked before this page opened: the wait up to the page opening is taken out of the age; once it is decided
          // before that moment, only the part that really ran is put back. One open ask at a time stands for any number of cards.
          if (name === 'approval.requested' && askedAt === null && stamp < seenAt) { askedAt = stamp; waitedBefore += seenAt - stamp; }
          if (name === 'approval.decided' && askedAt !== null) { if (stamp < seenAt) waitedBefore -= seenAt - stamp; askedAt = null; }
          const age = Math.max(0, seenAt - firstStamp - waitedBefore);
          setView(old => old.headStartMs === age ? old : { ...old, headStartMs: age });
        }
        // Adapted from hermes-agent@0a374d167 apps/desktop/src/store/session-states.ts:
        // reconcileBusyStatesOnReconnect: re-establish scoped state from authority.
        // 05.35: reload reconstructs from cursor zero; reconnect retains this
        // projection while reading only the suffix. A cancel request is durable
        // intent, never a terminal result or permission to restart the run.
        if (toolRecords.has(name)) calls++;
        if (name === 'run.cancel_requested') setView(old => ({ ...old, stopping: true }));
        if (name === 'tool.denied') {
          // Owner request 2026-10-21 (timeline): a refused call is a step too. The payload is the ToolDenial record (contracts.py):
          // the call's id, its tool and the fixed sentence the model read; nothing of policy's internals.
          const denial = event.payload as { tool_call_id?: unknown; tool?: unknown; reason?: unknown } | null;
          if (denial && typeof denial.tool_call_id === 'string' && typeof denial.tool === 'string') {
            const id = denial.tool_call_id, tool = denial.tool, reason = typeof denial.reason === 'string' ? denial.reason : undefined;
            setView(old => ({ ...old, tools: old.tools.some(item => item.tool_call_id === id)
              ? old.tools.map(item => item.tool_call_id === id ? { ...item, state: 'refused', reason, note: undefined } : item)
              : [...old.tools, { tool_call_id: id, tool, preview: '', state: 'refused', reason, started: Date.now() }] }));
          }
        }
        if (name === 'run.failed') {
          const { error, reason } = (event.payload ?? {}) as { error?: unknown; reason?: unknown };
          if (typeof error === 'string' && /^[\w.]{1,80}$/.test(error)) setView(old => ({ ...old, failure: error }));
          if (typeof reason === 'string' && /^[a-z_]{1,40}$/.test(reason)) setView(old => ({ ...old, failureReason: reason }));
        }
        if (terminals.has(name)) {
          close(); closeTools('Run ended');
          setView(old => ({ ...old, checking: true, connection: 'closed', noTools: calls === 0 }));
          void read();
        } else if (['approval.requested', 'approval.decided', 'run.resume_requested', 'run.claimed', 'segment.started',
          'segment.ended', 'run.interrupted', 'operation.outcome', 'operation.resolved'].includes(name)) {
          // A decision can precede resumption. Only the saved run read decides when activity can leave waiting_approval
          // and resume its timer. A run that waits for a decision ends its segment (`segment.ended`) AFTER it asked, and
          // only then is it saved as waiting: without that read the page can keep the status it read when the card
          // opened (M1, e2e lane B: "Working" with the timer running beside an open approval card).
          void read();
        }
      });
      listen('delta', data => {
        const delta = data as { kind?: string; text?: string };
        // Partial tool arguments are never shown, including in Advanced.
        if (delta.kind === 'text' && typeof delta.text === 'string') {
          const piece = delta.text;
          setView(old => ({ ...old, textBreak: false, replyFrom: old.textBreak ? old.text.length : old.replyFrom ?? 0,
            text: old.textBreak && old.text !== '' && !/\s$/.test(old.text) ? `${old.text}\n\n${piece}` : old.text + piece }));
        }
      });
      listen('delta.gap', () => { closeTools('Live update missed'); void read(); });
      listen('tool.started', data => {
        const tool = data as ToolStarted;
        if (typeof tool.tool_call_id !== 'string' || typeof tool.tool !== 'string' || typeof tool.preview !== 'string') return;
        setView(old => {
          if (old.tools.some(item => item.tool_call_id === tool.tool_call_id)) return old;
          const cut = withoutNote(old.text, old.replyFrom ?? 0, tool.tool);
          const text = cut ?? old.text;
          return { ...old, text, textBreak: text !== '', replyFrom: cut === null ? old.replyFrom : text.length, tools: [...old.tools, { ...tool, input: tool.preview, state: 'running', started: Date.now() }] };
        });
      });
      listen('tool.completed', data => {
        const tool = data as ToolCompleted;
        if (typeof tool.tool_call_id !== 'string' || typeof tool.error !== 'boolean' || !Number.isFinite(tool.duration)) return;
        setView(old => ({ ...old, tools: old.tools.map(item => item.tool_call_id === tool.tool_call_id
          ? { ...item, preview: typeof tool.preview === 'string' ? tool.preview : item.preview, result: typeof tool.preview === 'string' ? tool.preview : undefined,
            duration: Math.max(0, tool.duration), state: tool.error ? 'failed' : 'done', note: undefined } : item) }));
      });
    }
    actions.current = {
      refresh: () => { void read().then(result => { if (result && !terminal && !source && attempts < 2) connect(); }); },
      retry: () => {
        attempts = 0; window.clearTimeout(retryTimer);
        void read().then(result => { if (result && !terminal) connect(); else if (result === null) askAgain(); });
      },
    };
    void read().then(result => { if (result && !terminal) connect(); });
    return () => { disposed = true; window.clearTimeout(retryTimer); abort.abort(); close(); };
  }, [workspaceId, runId, resultReader]);
  return { ...view, refresh: () => actions.current.refresh(), retry: () => actions.current.retry() };
}
