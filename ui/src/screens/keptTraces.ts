import type { FinishedTrace } from '../components/RunActivity';

/** The "How it answered" of each answer this tab watched end, by run id, shared by every console in the tab: the Live preview and the
 * Try page are different consoles, and a run opened on the page from the preview is the same answer, so it keeps its trace.
 * Only what was seen is kept: a run this tab never watched end (a reload empties this, so does opening a link) has no trace, and none
 * is made up. The newest ones are kept, a few dozen, so a long session holds no more than that. */
const KEPT = 50;
const traces = new Map<string, FinishedTrace>();

export function keepTrace(runId: string, trace: FinishedTrace) {
  const earlier = traces.get(runId);
  // a console that opened the run after it ended knows less (no working time): it does not replace what was seen live
  if (earlier && trace.seconds === undefined && earlier.seconds !== undefined) return;
  traces.delete(runId);
  traces.set(runId, trace);
  while (traces.size > KEPT) traces.delete(traces.keys().next().value as string);
}

export function keptTrace(runId: string): FinishedTrace | undefined {
  return traces.get(runId);
}
