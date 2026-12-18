import { ApiFixError, requestJson } from './client';
import type { BrainTranscript, QuestionAnswer, WorkspaceRunResult, StartBody } from './generated';
import { connectionNeed } from './credentialClient';
import type { ConnectionNeed } from './credentialClient';

// These are display projections from existing dictionary host reads, not a new
// admission or wire protocol. Discard tool arguments and unknown message parts.
// A `questionCard` is a question card the brain asked (P29): kept in the history as a read-only record, with `reply` the text of
// the next message the client sent, which is how the card was answered.
// A `buildRecord` is a build card the client decided (P59): kept in the history as a read-only record of what the card showed.
export type BuildRecord = { decision: 'approved' | 'declined'; purpose: string | null; knowledgeSources: string[]; connections: string[];
  perRunCap: string | null; perDayCap: string | null; decidedAt: string | null };
// `actions` are the brain's action cards of one turn (BF.3 slice): only `start_build` exists here, each read again from the wire
// (a card of any other kind, a wrong type or an over-long text is left out). Display data: a card never starts anything by itself.
export type StartBuildCard = { kind: 'start_build'; label: string; brief: string };
export const ACTION_LABEL_MAX = 60;     // Appendix B (brain-first-studio §3.3): the label and brief limits the host enforces
export const ACTION_BRIEF_MAX = 2000;
export const MAX_ACTION_CARDS = 3;
/** one line of the designer's own checklist (its `update_checklist` call). The designer's working note, never a platform fact. */
export type ChecklistItem = { text: string; status: 'pending' | 'in_progress' | 'done' };
const CHECKLIST_STATUSES: ReadonlyArray<unknown> = ['pending', 'in_progress', 'done'];
export type DesignerMessage = { id: string; who: 'you' | 'designer'; text: string; credentialRequest?: ConnectionNeed;
  /** the designer's checklist as its latest call in this run left it (earlier versions of the same run are not shown). */
  checklist?: ChecklistItem[];
  /** the host withdrew this card: the draft no longer uses its connection. */
  credentialWithdrawn?: boolean;
  questionCard?: { answer: QuestionAnswer; reply?: string }; buildRecord?: BuildRecord; actions?: StartBuildCard[];
  /** RF-21: a platform event, not anyone's words: the host started this designer turn for the autopilot window (`autopilot_wake`), or
   * after a build so the designer goes on testing and improving it (`improve_after_build`), or because the live agent got new
   * raised or flagged answers (`improve_on_feedback`). */
  event?: DesignerEvent;
  /** a record line the host made from its own records (the person's Go live, a switch, Stop, Start again, going back, a reading),
   * never from anyone's words. */
  record?: RecordLine;
  /** Proof round 1, bug 4: the names of the files the person attached to this message. The host keeps the files' text (the model's
   * copy, in its untrusted-data wrapper) out of the person's own words and names them here. */
  attachments?: string[] };
/** One record line (hosts/workspace_transcripts.py `ledger_records`, `reading_records`, `evaluation_records`): what happened, the
 * version or the page count; for a finished self-test, the questions that passed (`count`) of all its questions (`of`), both null
 * when none was graded. */
export type RecordKind = 'go_live' | 'switch' | 'stop' | 'start' | 'restore' | 'pages_read' | 'document_read' | 'self_test';
export type RecordLine = { kind: RecordKind; version: number | null; count: number | null; of: number | null; at: string };
const RECORD_KINDS: ReadonlyArray<unknown> = ['go_live', 'switch', 'stop', 'start', 'restore', 'pages_read', 'document_read', 'self_test'];
const whole = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : null;
/** The record of a `record` part, or null for a part that is not a well-formed line (it is then not shown at all). A reading needs its
 * page count; a line about a version may lack the number. */
export function recordLine(value: unknown): RecordLine | null {
  const item = record(value);
  if (!RECORD_KINDS.includes(item.record) || typeof item.at !== 'string') return null;
  const kind = item.record as RecordKind, count = whole(item.count);
  if ((kind === 'pages_read' || kind === 'document_read') && count === null) return null;
  // a self-test's counts come as a pair or not at all: one without the other is not said
  const of = kind === 'self_test' ? whole(item.of) : null;
  const counted = kind !== 'self_test' || (count !== null && of !== null && count <= of);
  return { kind, version: whole(item.version), count: counted ? count : null, of: counted ? of : null, at: item.at };
}
export type DesignerEvent = 'autopilot_wake' | 'improve_after_build' | 'improve_on_feedback';
const DESIGNER_EVENTS: ReadonlyArray<unknown> = ['autopilot_wake', 'improve_after_build', 'improve_on_feedback'];
/** `earlier` (the Home transcript only): the cursor of the next older page of the person's Home conversation, or null. */
export type DesignerHistory = { sessionId: string; latestRunId: string | null; messages: DesignerMessage[]; earlier: string | null;
  /** The Home transcript only: when its newest run began (ISO 8601 from the host's run record), or null (none yet, or a host that does not say). */
  latestAt: string | null };
const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : {};
/** The record of a `build` part (P59), or null for a part that is not a well-formed decided card (it is then not shown at all). */
function buildRecord(value: unknown): BuildRecord | null {
  const item = record(value);
  const decision = item.decision === 'approved' ? 'approved' : item.decision === 'declined' ? 'declined' : null;
  if (!decision) return null;
  const text = (field: unknown) => typeof field === 'string' && field.trim() ? field : null;
  const names = (field: unknown) => Array.isArray(field) ? field.filter((name): name is string => typeof name === 'string') : [];
  return { decision, purpose: text(item.purpose), knowledgeSources: names(item.knowledge_sources), connections: names(item.connections),
    perRunCap: text(item.per_run_cap), perDayCap: text(item.per_day_cap), decidedAt: text(item.decided_at) };
}
/** The questions of a `question` part, or null for a part that is not a well-formed card (it is then not shown at all). */
export function questionAnswer(value: unknown): QuestionAnswer | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const items = value.map(record);
  if (!items.every(item => typeof item.question === 'string' && item.question.trim())) return null;
  return { questions: items.map(item => ({ question: item.question as string,
    choices: Array.isArray(item.choices) ? item.choices.filter((choice): choice is string => typeof choice === 'string') : null,
    multi_select: item.multi_select === true })) };
}
/** The items of a `checklist` part, or null for a part that is not a well-formed list (it is then not shown at all). */
export function checklistItems(value: unknown): ChecklistItem[] | null {
  if (!Array.isArray(value)) return null;
  const items = value.map(record);
  return items.every(item => typeof item.text === 'string' && item.text.trim() && CHECKLIST_STATUSES.includes(item.status))
    ? items.map(item => ({ text: item.text as string, status: item.status as ChecklistItem['status'] })) : null;
}
/** The cards of an `actions` part: well-formed `start_build` cards only (label without control or format characters), at most three. */
export function startBuildCards(value: unknown): StartBuildCard[] {
  if (!Array.isArray(value)) return [];
  return value.map(record).flatMap(item => item.kind === 'start_build' && typeof item.label === 'string' && typeof item.brief === 'string'
    && item.label.trim() && item.brief.trim() && item.label.length <= ACTION_LABEL_MAX && item.brief.length <= ACTION_BRIEF_MAX
    && !/[\p{Cc}\p{Cf}]/u.test(item.label.replace(/[\u200C\u200D]/g, ''))   // no control or format character (a newline, a bidi override); the Persian joiners stay
    ? [{ kind: 'start_build' as const, label: item.label, brief: item.brief }] : []).slice(0, MAX_ACTION_CARDS);
}
/** The run a transcript part belongs to: its id is `<run id>:<message>:<part>…` (hosts/workspace_transcripts.py). */
const runOf = (id: string) => id.slice(0, id.indexOf(':'));
const path = (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}`;

/** BF.6: the one projection of a `BrainTranscript` (the design transcript and the person's Home transcript share its parts). */
export function projectHistory(data: BrainTranscript & { readonly earlier?: string | null; readonly latest_at?: string | null }, fallbackSessionId: string): DesignerHistory {
  if (!Array.isArray(data.messages) || !(data.session_id === null || typeof data.session_id === 'string')) {
    throw new Error('The saved design conversation could not be read.');
  }
  const messages = data.messages.flatMap(value => {
    const message = record(value);
    if (!['user', 'assistant'].includes(String(message.role)) || !Array.isArray(message.parts)) return [];
    const all = message.parts.map(record);
    const parts = all.filter(part => part.kind === 'text' && typeof part.text === 'string' && typeof part.id === 'string');
    const requests: DesignerMessage[] = all.flatMap(part => {
      const need = part.kind === 'credential_request' && typeof part.id === 'string' ? connectionNeed(part.need) : null;
      return need ? [{ id: String(part.id), who: 'designer' as const, text: '', credentialRequest: need,
        ...(part.withdrawn === true ? { credentialWithdrawn: true } : {}) }] : [];
    });
    const cards: DesignerMessage[] = all.flatMap(part => {
      const answer = part.kind === 'question' && typeof part.id === 'string' ? questionAnswer(part.questions) : null;
      return answer ? [{ id: String(part.id), who: 'designer' as const, text: '', questionCard: { answer } }] : [];
    });
    const builds: DesignerMessage[] = all.flatMap(part => {
      const build = part.kind === 'build' && typeof part.id === 'string' ? buildRecord(part) : null;
      return build ? [{ id: String(part.id), who: 'designer' as const, text: '', buildRecord: build }] : [];
    });
    // RF-21, the host marks a run it started by itself (from its admission, never from the text)
    const events: DesignerMessage[] = all.flatMap(part => part.kind === 'event' && DESIGNER_EVENTS.includes(part.event) && typeof part.id === 'string'
      ? [{ id: String(part.id), who: 'designer' as const, text: '', event: part.event as DesignerEvent }] : []);
    const records: DesignerMessage[] = all.flatMap(part => {
      const line = part.kind === 'record' && typeof part.id === 'string' ? recordLine(part) : null;
      return line ? [{ id: String(part.id), who: 'designer' as const, text: '', record: line }] : [];
    });
    const actions: DesignerMessage[] = all.flatMap(part => {
      const shown = part.kind === 'actions' && typeof part.id === 'string' ? startBuildCards(part.cards) : [];
      return shown.length ? [{ id: String(part.id), who: 'designer' as const, text: '', actions: shown }] : [];
    });
    const checklists: DesignerMessage[] = all.flatMap(part => {
      const items = part.kind === 'checklist' && typeof part.id === 'string' ? checklistItems(part.items) : null;
      return items ? [{ id: String(part.id), who: 'designer' as const, text: '', checklist: items }] : [];
    });
    const files = message.role === 'user' ? parts.flatMap(part => Array.isArray(part.attachments)
      ? part.attachments.filter((name): name is string => typeof name === 'string' && name.trim() !== '') : []) : [];
    return [...(parts.length ? [{ id: parts.map(part => part.id).join('|'),
      who: message.role === 'user' ? 'you' as const : 'designer' as const,
      text: parts.map(part => part.text).join('\n'), ...(files.length ? { attachments: files } : {}) }] : []), ...records, ...events, ...requests, ...cards, ...builds, ...actions, ...checklists];
  }).filter((message, index, all) => !message.checklist   // a run shows its checklist once, as its latest call left it
    || !all.slice(index + 1).some(later => later.checklist && runOf(later.id) === runOf(message.id))).map((message, index, all): DesignerMessage => {
    const reply = message.questionCard && all.slice(index + 1).find(next => next.who === 'you' && next.text);
    return reply ? { ...message, questionCard: { ...message.questionCard!, reply: reply.text } } : message;
  });
  return { sessionId: typeof data.session_id === 'string' ? data.session_id : fallbackSessionId,
    latestRunId: typeof data.latest_run_id === 'string' ? data.latest_run_id : null, messages: cardsLast(messages),
    earlier: typeof data.earlier === 'string' && data.earlier ? data.earlier : null,
    latestAt: typeof data.latest_at === 'string' && data.latest_at ? data.latest_at : null };
}
/** A turn's cards come after the brain's words in the thread (the host saves the card with the tool call, before the closing
 * reply): within each turn, between two messages of the person, the action cards move behind the rest. */
function cardsLast(messages: DesignerMessage[]): DesignerMessage[] {
  const out: DesignerMessage[] = [];
  let held: DesignerMessage[] = [];
  for (const message of messages) {
    if (message.who === 'you' || message.event || message.record) { out.push(...held, message); held = []; }
    else if (message.actions) held.push(message);
    else out.push(message);
  }
  return [...out, ...held];
}

export const designerClient = {
  async proposal(workspaceId: string, signal?: AbortSignal): Promise<string | null> {
    try {
      const file = record(await requestJson<unknown>(`${path(workspaceId)}/files/design/proposed-spec.json?optional=true`, { signal }));
      // A workspace that has no proposal yet (a typed draft, nothing designed) answers 404 or an empty file: that is "no
      // proposal", said quietly by the caller, never a red error (e2e lane B). Only a file that is there and unreadable is one.
      if (file.content === null || file.content === undefined || (typeof file.content === 'string' && !file.content.trim())) return null;
      if (typeof file.content !== 'string') throw new Error('The saved design proposal could not be read.');
      const spec = record(JSON.parse(file.content));
      return typeof spec.system_prompt === 'string' && spec.system_prompt.trim() ? spec.system_prompt : 'A design proposal is saved.';
    } catch (failure) {
      // 404 is a workspace with no proposal; 400 is how the host answered for a typed draft before it learned to say 404 (lane A, E08).
      if (failure instanceof ApiFixError && (failure.status === 404 || failure.status === 400)) return null;
      throw failure;
    }
  },
  async history(workspaceId: string, signal?: AbortSignal): Promise<DesignerHistory> {
    return projectHistory(await requestJson<BrainTranscript>(`${path(workspaceId)}/brain/transcript`, { signal }), `brain:${workspaceId}`);
  },
  start: (sessionId: string, body: StartBody) => requestJson<{ run_id: string }>(
    `/api/sessions/${encodeURIComponent(sessionId)}/runs`, { method: 'POST', body: JSON.stringify(body) }),
  result: (workspaceId: string, runId: string, signal?: AbortSignal) => requestJson<WorkspaceRunResult>(
    `${path(workspaceId)}/brain/runs/${encodeURIComponent(runId)}`, { signal }),
};
