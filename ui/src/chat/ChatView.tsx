import { FileText, Globe, Paperclip, SquarePen, Square, ThumbsDown, ThumbsUp, X } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { StreamingMarkdown } from '../components/ui/StreamingMarkdown';
import { ChatApi, ChatError, randomKey, readHandoff, type AttachedFile, type AttachRefusal, type ChatConfig, type HandoffView, type Rating, type RunView, type Source } from './api';
import { layoutDirection, messagesFor, pageLanguage, type Messages } from './i18n';
import { CopyAnswer, PendingProgress, StepsFold } from './ProgressView';
import { addLooking, applyActivity, readLooking, readSteps, type StepRecord } from './progress';
import { attachableFiles } from './attachable';
import { readableSourceTitle } from './sourceTitle';

// 05.53 / 05.57: the delivered chat. One view for the chat page and the widget. Text direction: the layout follows the
// agent's language setting; each message sets its own direction from its text (dir="auto" and, per paragraph,
// unicode-bidi: plaintext in chat.css), so Persian with English words in it stays readable either way round.
// a pending answer shows its progress steps (`steps`, from the stream's `activity` frames) and the time spent (`startedAt`); a finished
// or stopped one folds them away (`endedAt` closes the count). The answer is the saved result.
// while a turn is pending its `text` is only a preview, built from the stream's `answer` pieces (`retract` clears it) and shown under
// the compact progress; `looking` holds the documents the stream said the agent opened. The saved result replaces the preview in full, and
// neither the preview nor a run that failed or was stopped keeps any of it (the save effect below blanks the text).
// #129: a question is on the page, and so in storage, before it is sent: its answer turn is `sending` with the message's request key and
// conversation until the host takes it (then `streaming` with its run). A reload in between sends exactly that again; the host answers a
// repeated key with the same run, so the visitor gets the one answer and no second run starts.
//  (2): an `ended` turn is the one plain line where an anonymous visitor's conversation ended with their identity (a new visitor
// token is a new subject, so the agent remembers nothing above it); the turns above it are the earlier conversation's.
type Turn = { id: number; role: 'you' | 'agent' | 'ended'; text: string; state: 'done' | 'sending' | 'streaming' | 'waiting' | 'failed' | 'stopped';
  runId?: string; rated?: Rating | 'closed'; sources?: Source[]; steps?: StepRecord[]; looking?: string[]; startedAt?: number; endedAt?: number;
  requestKey?: string; conversationId?: string; handoff?: HandoffView; checked?: 'yes' | 'no' | 'closed'; failure?: FailureWord;
  /** on a question: the names of the documents it carried; on its answer turn: their references, so a resend names them again. */
  files?: string[]; attachmentRefs?: string[] };
/** How far from the end of the log (px) a visitor still counts as reading the end: the page then follows new text. */
const FOLLOW_SLACK = 80;
const LOG_LIMIT = 40;
const POLL_MS = 1500;
const POLL_TRIES = 120;

/** The sources worth showing from a host answer or a stored log: well-formed ones only, at most eight. */
function readSources(value: unknown): Source[] {
  if (!Array.isArray(value)) return [];
  return value.filter((each): each is Source => !!each && typeof each.title === 'string' && each.title !== ''
    && (each.url === null || typeof each.url === 'string')).slice(0, 8);
}

/** The starter questions the agent's owner chose (at most four, each one a sendable message), else none. */
function readStarters(value: unknown, limit: number): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((each): each is string => typeof each === 'string' && each.trim() !== '' && each.length <= limit).map(each => each.trim()).slice(0, 4);
}
/** The first letter of the agent's name, for the round tile beside it (the page has no picture to show). */
function initialOf(title: string): string { return Array.from(title.trim())[0]?.toLocaleUpperCase() ?? '?'; }
const stamp = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) ? value : undefined;
const id = (value: unknown, pattern: RegExp): string | undefined => typeof value === 'string' && pattern.test(value) ? value : undefined;
/** Why a failed message failed, as the host names it (hosts/delivery_widget.py, the run's `failure`): a reason only the agent's
 * owner can fix, by its code to the agent's own team, and `unavailable` (one neutral word) to a public visitor; `day_limit` to
 * everyone: the agent stopped at its day limit (hosts/day_limit.py). Anything else: none. */
type FailureWord = 'byok_key_unavailable' | 'provider_auth' | 'model_settings_refused' | 'unavailable' | 'day_limit';
const FAILURE_WORDS: ReadonlySet<string> = new Set(['byok_key_unavailable', 'provider_auth', 'model_settings_refused', 'unavailable', 'day_limit']);
const readFailure = (value: unknown): FailureWord | undefined => typeof value === 'string' && FAILURE_WORDS.has(value) ? value as FailureWord : undefined;
/** The failed turn's sentence: the reason's own one in the team chat only (the owner reads what to fix, the rest whom to ask), the
 * neutral one for `unavailable`, else the page's "please try again". A public page shows no reason even if a host sent one. */
function failedSentence(words: Messages, failure: FailureWord | undefined, team: { owner: boolean } | undefined): string {
  if (failure === 'unavailable') return words.failedUnavailable;
  if (failure === 'day_limit') return words.failedDayLimit;
  if (!team) return words.failed;
  const owner = team.owner;
  if (failure === 'byok_key_unavailable') return owner ? words.failedOwnKey : words.failedOwnKeyTeam;
  if (failure === 'provider_auth') return owner ? words.failedProviderAuth : words.failedProviderAuthTeam;
  if (failure === 'model_settings_refused') return owner ? words.failedModelSettings : words.failedModelSettingsTeam;
  return words.failed;
}
const pendingState = (state: Turn['state']) => state === 'sending' || state === 'streaming' || state === 'waiting';
/** The turns with the line that says the conversation above has ended, once: never two in a row. */
function endedAfter(turns: Turn[], id: number, before?: number): Turn[] {
  const at = before === undefined ? turns.length : Math.max(0, turns.findIndex(turn => turn.id === before));
  if (at === 0 || turns[at - 1]?.role === 'ended') return turns;
  return [...turns.slice(0, at), { id, role: 'ended', text: '', state: 'done' }, ...turns.slice(at)];
}
/** A stored turn as the page may use it: a `sending` turn without a well-formed key and conversation cannot be sent again, so it failed. */
function readTurn(turn: Turn): Turn {
  const requestKey = id(turn.requestKey, /^[0-9a-f]{32}$/);
  const conversationId = id(turn.conversationId, /^[0-9a-f]{16,32}$/);
  const files = Array.isArray(turn.files) ? turn.files.filter((name): name is string => typeof name === 'string').slice(0, 8) : undefined;
  const attachmentRefs = Array.isArray(turn.attachmentRefs) ? turn.attachmentRefs.filter((ref): ref is string => typeof ref === 'string' && /^[0-9a-f]{32}$/.test(ref)).slice(0, 8) : undefined;
  const kept = { ...turn, files, attachmentRefs, sources: readSources(turn.sources), steps: readSteps(turn.steps), looking: readLooking(turn.looking), handoff: readHandoff(turn.handoff), failure: readFailure(turn.failure),
    startedAt: stamp(turn.startedAt), endedAt: stamp(turn.endedAt), requestKey, conversationId };
  return turn.state === 'sending' && (!requestKey || !conversationId) ? { ...kept, state: 'failed', text: '' } : kept;
}

function logKey(config: ChatConfig, scope: string): string { return `agentogami_chat_log:${config.public_key}:${scope}`; }
function readLog(config: ChatConfig, scope: string): Turn[] {
  try {
    const raw = sessionStorage.getItem(logKey(config, scope));
    const turns = raw ? JSON.parse(raw) as Turn[] : [];
    return Array.isArray(turns) ? turns.filter(turn => turn && typeof turn.text === 'string').map(readTurn).slice(-LOG_LIMIT) : [];
  } catch { return []; }
}

/** under an answer that handed the visitor to a person. While it waits, or when nobody took it in time, a visitor the
 * team cannot reach yet is asked for one email address or phone number (optional, with a name); a visitor the client signed in is
 * never asked. When nobody took it, the host's own sentence says so. The contact goes to the host only; the agent never sees it. */
function HandoffLine({ api, runId, handoff, words, variant, turnId, onSaved }: {
  api: ChatApi; runId: string; handoff: HandoffView; words: ReturnType<typeof messagesFor>; variant: 'page' | 'widget'; turnId: number; onSaved: () => void;
}) {
  const [contact, setContact] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [saved, setSaved] = useState(false);
  const open = handoff.contact === 'none' && !saved && (handoff.state === 'waiting' || handoff.state === 'not_picked_up');
  const send = async () => {
    if (!contact.trim() || busy) return;
    setBusy(true); setProblem('');
    try {
      const result = await api.leaveContact(runId, contact, name);
      if (result === 'saved') { setSaved(true); onSaved(); }
      else setProblem(result === 'invalid' ? words.contactInvalid : words.contactFailed);
    } catch { setProblem(words.contactFailed); }
    finally { setBusy(false); }
  };
  const id = `chat-contact-${variant}-${turnId}`;
  return <div className="chat-handoff">
    {handoff.notice && <p className="chat-handoff-notice" role="note" dir="auto">{handoff.notice}</p>}
    {saved && <p className="chat-thanks" role="status">{words.contactSaved}</p>}
    {open && <form className="chat-contact" onSubmit={event => { event.preventDefault(); void send(); }}>
      {handoff.state === 'waiting' && <p className="chat-contact-ask">{words.contactAsk}</p>}
      <label className="chat-comment-label" htmlFor={id}>{words.contactLabel}</label>
      <input id={id} className="chat-input chat-contact-input" dir="ltr" type="text" inputMode="email" autoComplete="email" maxLength={254}
        value={contact} disabled={busy} aria-invalid={problem === words.contactInvalid || undefined} onChange={event => setContact(event.target.value)} />
      <label className="chat-comment-label" htmlFor={`${id}-name`}>{words.contactName}</label>
      <input id={`${id}-name`} className="chat-input chat-contact-input" dir="auto" type="text" autoComplete="name" maxLength={80}
        value={name} disabled={busy} onChange={event => setName(event.target.value)} />
      <div className="chat-comment-actions">
        <button type="submit" className="ui-button ui-button--primary" disabled={busy || !contact.trim()}>{words.contactSend}</button>
      </div>
      {problem && <p className="chat-note" role="alert">{problem}</p>}
    </form>}
  </div>;
}

/** `team`: Studio's team chat; only there a finished answer keeps its folded steps line ("3 steps · 24 s"). A visitor on the public page
 * or the widget sees steps while the answer is being written and nothing under it afterwards. `owner` picks the owner's wording of a failure reason (what to fix) over the team's (whom to ask);
 * `settings` is the link shown under such a reason, for the owner. */
export function ChatView({ api, config, variant, onClose, team }: {
  api: ChatApi; config: ChatConfig; variant: 'page' | 'widget'; onClose?: () => void; team?: { owner: boolean; settings?: ReactNode };
}) {
  const language = pageLanguage(config.language, navigator.language);
  const words = messagesFor(language);
  const direction = layoutDirection(config.direction, language);
  const [turns, setTurns] = useState<Turn[]>(() => {
    api.purgeStale(config.public_key);
    const kept = readLog(config, api.scope);
    //  (2): a tab whose anonymous identity has ended shows the end at once, before the visitor asks anything.
    return kept.length > 0 && kept[kept.length - 1].role !== 'ended' && api.identityEnded() ? endedAfter(kept, kept.reduce((top, turn) => Math.max(top, turn.id), 0) + 1) : kept;
  });
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [feedbackOn, setFeedbackOn] = useState(config.feedback);
  const [commenting, setCommenting] = useState<number | null>(null);
  const [comment, setComment] = useState('');
  /** the documents attached for the next message (each already kept by the host for this conversation), and whether one is on its way */
  const [attached, setAttached] = useState<AttachedFile[]>([]);
  const [attaching, setAttaching] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const next = useRef(turns.reduce((top, turn) => Math.max(top, turn.id), 0) + 1)  // past every stored id, not just the count (the log keeps the last 40);
  const abort = useRef<AbortController | null>(null);
  const log = useRef<HTMLDivElement>(null);
  /** whether the log follows its end. True while the visitor is at (or near) the end; a visitor who scrolled up is left alone,
   * and sending a message jumps to the end again. */
  const following = useRef(true);

  useEffect(() => () => abort.current?.abort(), []);
  useEffect(() => {
    // A pending answer is kept too (without its partial text), so a reload can pick the run up again.
    const settled = turns.map(turn => pendingState(turn.state) ? { ...turn, text: '' } : turn).slice(-LOG_LIMIT);
    try { sessionStorage.setItem(logKey(config, api.scope), JSON.stringify(settled)); } catch { /* Storage is a convenience. */ }
  }, [turns, config, api]);
  useLayoutEffect(() => {
    const element = log.current;
    if (element && following.current) element.scrollTop = element.scrollHeight;
  }, [turns]);
  const onScroll = () => {
    const element = log.current;
    if (element) following.current = element.scrollHeight - element.scrollTop - element.clientHeight <= FOLLOW_SLACK;
  };

  const patch = useCallback((id: number, change: (turn: Turn) => Turn) => {
    setTurns(old => old.map(turn => turn.id === id ? change(turn) : turn));
  }, []);

  /** Follow one run to its end: the progress steps from the stream (a preview of the work), then the saved result (the truth). Throws
   * when the saved result cannot be read; returns quietly when the view is closed. the answer's preview comes from the same stream;
   * a run picked up again after a reload (`preview` false) shows none, because the stream carries only what is written from now on, so
   * the preview would start in the middle of a sentence. */
  const follow = useCallback(async (agentId: number, runId: string, stop: AbortController, preview = true) => {
    //  review: a stream sends many small `answer` pieces, and each one cost a state update, a full markdown render and a storage
    // write. The pieces are gathered and applied once per animation frame (no new number). What is gathered is dropped, never applied
    // late, when the preview is withdrawn (`retract`) or the turn ends some other way: the saved result, a failure, Stop, or the view
    // closing (the abort), so nothing pending can land after them.
    let gathered = '';
    let frame = 0;
    const drop = () => { if (frame) cancelAnimationFrame(frame); frame = 0; gathered = ''; };
    const flush = () => {
      frame = 0;
      const pieces = gathered;
      gathered = '';
      // the first piece after a wait (the run goes on) replaces the waiting sentence instead of running on from it
      if (pieces && !stop.signal.aborted) patch(agentId, turn => turn.state === 'streaming' ? { ...turn, text: turn.text + pieces }
        : turn.state === 'waiting' ? { ...turn, text: pieces, state: 'streaming' } : turn);
    };
    stop.signal.addEventListener('abort', drop, { once: true });
    const settle = (view: RunView): boolean => {
      // The saved answer replaces the preview in full, whatever the preview said; any other state shows none of it either.
      if (view.state !== 'working') drop();
      const handoff = readHandoff(view.handoff);   // whether the run handed the visitor to a person, and how they can be reached
      if (view.state === 'done') patch(agentId, turn => ({ ...turn, text: view.answer, state: 'done', sources: readSources(view.citations), endedAt: Date.now(), handoff }));
      else if (view.state === 'failed') patch(agentId, turn => ({ ...turn, text: '', state: 'failed', endedAt: Date.now(), failure: readFailure(view.failure) }));
      // the host's fixed sentence (a person on the team was asked); never the preview, which ends here
      else if (view.state === 'waiting') patch(agentId, turn => ({ ...turn, text: view.answer, state: 'waiting', handoff }));
      else patch(agentId, turn => ({ ...turn, state: 'streaming' }));
      return view.state === 'done' || view.state === 'failed';
    };
    let finished = false;
    // Tool frames are live only (no replay): a reload that picks the run up again keeps the steps it already showed and adds the
    // ones still to come ( review).
    try {
      try {
        for await (const item of api.events(runId, stop.signal)) {
          if (item.event === 'activity') patch(agentId, turn => ({ ...turn, steps: applyActivity(turn.steps ?? [], item.step, item.state) }));
          else if (item.event === 'answer') { if (preview) { gathered += item.text; if (!frame) frame = requestAnimationFrame(flush); } }
          else if (item.event === 'retract') { drop(); patch(agentId, turn => turn.state === 'streaming' ? { ...turn, text: '' } : turn); }
          else if (item.event === 'source') patch(agentId, turn => ({ ...turn, looking: addLooking(turn.looking ?? [], item.title) }));
          else if (settle(await api.result(runId, stop.signal))) { finished = true; break; }
        }
      } catch (reason) {
        if ((reason as Error)?.name === 'AbortError') return;
        // The stream is a preview: the saved result is the truth, so read it instead.
      }
      for (let tries = 0; !finished && tries < POLL_TRIES && !stop.signal.aborted; tries++) {
        finished = settle(await api.result(runId, stop.signal));
        if (!finished) await new Promise(resolve => setTimeout(resolve, POLL_MS));
      }
      // a run that still waits for the team has not failed: it stays waiting (a reload follows it again), so a visitor who left
      // a contact is not told "that did not work" while nobody has looked yet
      if (!finished && !stop.signal.aborted) patch(agentId, turn => turn.state === 'waiting' ? turn : ({ ...turn, state: 'failed', text: '', endedAt: Date.now() }));
    } finally {
      drop();
      stop.signal.removeEventListener('abort', drop);
    }
  }, [api, patch]);

  /** Send one question that is already on the page (`youId`, with its answer turn `agentId` in `sending`) and follow its answer. A
   * question the host did not take goes back to the composer, as before #129; one it took and that then failed says so in its turn. */
  const deliver = useCallback(async (youId: number, agentId: number, text: string, requestKey: string, conversationId: string, stop: AbortController, refs: string[] = []) => {
    setNote('');
    setBusy(true);
    let started = false;
    try {
      const sent = await api.send(text, requestKey, conversationId, stop.signal, refs);
      if (stop.signal.aborted) return;
      started = true;
      patch(agentId, turn => ({ ...turn, state: 'streaming', runId: sent.runId }));
      if (sent.ended) { const line = next.current++; setTurns(old => endedAfter(old, line, youId)); }
      await follow(agentId, sent.runId, stop);
    } catch (reason) {
      if ((reason as Error)?.name === 'AbortError' || stop.signal.aborted) return;
      const kind = reason instanceof ChatError ? reason.kind : 'connection';
      setNote(kind === 'busy' ? words.busy : kind === 'connection' ? words.connection : words.unavailable);
      if (started) patch(agentId, turn => ({ ...turn, state: 'failed', text: '', endedAt: Date.now() }));
      else {
        setTurns(old => old.filter(turn => turn.id !== youId && turn.id !== agentId));
        setInput(text);
      }
    } finally {
      if (abort.current === stop) setBusy(false);
    }
  }, [api, patch, words, follow]);

  const ask = useCallback(async (text: string, files: AttachedFile[] = []) => {
    const youId = next.current++;
    const agentId = next.current++;
    following.current = true;   // sending a message jumps to the end
    const requestKey = randomKey();
    const conversationId = api.conversation();
    // a file attached to a conversation that has since ended belongs to that one; the message goes without it
    const carried = files.filter(file => file.conversationId === conversationId);
    const names = carried.length > 0 ? carried.map(file => file.name) : undefined;
    const refs = carried.map(file => file.ref);
    //  (2): an identity known to have ended shows its line before the question at once; one found on the way, after the send.
    const line = api.identityEnded() ? next.current++ : undefined;
    setTurns(old => {
      const added: Turn[] = [...old, { id: youId, role: 'you', text, state: 'done', files: names }, { id: agentId, role: 'agent', text: '', state: 'sending',
        requestKey, conversationId, steps: [], looking: [], startedAt: Date.now(), attachmentRefs: refs.length > 0 ? refs : undefined }];
      return line === undefined ? added : endedAfter(added, line, youId);
    });
    const stop = new AbortController();
    abort.current = stop;
    await deliver(youId, agentId, text, requestKey, conversationId, stop, refs);
  }, [api, deliver]);

  // A reload while an answer is pending: the page kept the question and the run (see the save above), so it picks the run
  // up again here and shows the answer when the saved result says it is done. Nothing is sent a second time. #129: a question
  // whose send had not come back is sent again with its own request key and conversation, which the host answers with the same run.
  useEffect(() => {
    const pending = turns.filter(turn => turn.role === 'agent' && turn.runId && (turn.state === 'streaming' || turn.state === 'waiting'));
    const unsentAt = turns.findIndex(turn => turn.role === 'agent' && turn.state === 'sending');
    const unsent = unsentAt >= 0 ? turns[unsentAt] : undefined;
    const question = unsentAt > 0 && turns[unsentAt - 1].role === 'you' ? turns[unsentAt - 1] : undefined;
    if (unsent && !question) setTurns(old => old.filter(turn => turn.id !== unsent.id));
    const resend = unsent && question ? { unsent, question } : undefined;
    if (pending.length === 0 && !resend) return;
    const stop = new AbortController();
    abort.current = stop;
    setBusy(true);
    void (async () => {
      try {
        for (const turn of pending) await follow(turn.id, turn.runId!, stop, false);
        if (resend && !stop.signal.aborted) {
          await deliver(resend.question.id, resend.unsent.id, resend.question.text, resend.unsent.requestKey!, resend.unsent.conversationId!, stop, resend.unsent.attachmentRefs ?? []);
        }
      } catch (reason) {
        if ((reason as Error)?.name === 'AbortError') return;
        //  (2): an answer of an identity that has ended cannot be read any more; the line under it says why, and no error does.
        const ended = api.takeLapsed();
        setNote(ended ? '' : reason instanceof ChatError && reason.kind === 'connection' ? words.connection : words.unavailable);
        for (const turn of pending) patch(turn.id, old => old.state === 'done' ? old : { ...old, state: 'failed', text: '', endedAt: Date.now() });
        if (ended) { const line = next.current++; setTurns(old => endedAfter(old, line)); }
      } finally {
        if (abort.current === stop) setBusy(false);
      }
    })();
    return () => stop.abort();
    // Once, on mount: the turns read from storage are the ones to resume.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const rate = async (turn: Turn, rating: Rating) => {
    if (!turn.runId) return;
    try {
      const result = await api.feedback(turn.runId, rating);
      if (result === 'off') { setFeedbackOn(false); return; }
      patch(turn.id, old => ({ ...old, rated: rating }));
      setCommenting(rating === 'down' && result === 'saved' ? turn.id : null);
      setComment('');
    } catch { setNote(words.feedbackFailed); }
  };
  /** the visitor's Yes or No to "Did you get your answer?", asked once, under the newest answer only. */
  const checkIn = async (turn: Turn, answer: 'yes' | 'no') => {
    if (!turn.runId) return;
    try {
      const result = await api.checkIn(turn.runId, answer);
      if (result === 'off') { setFeedbackOn(false); return; }
      patch(turn.id, old => ({ ...old, checked: result === 'saved' ? answer : 'closed' }));
    } catch { setNote(words.feedbackFailed); }
  };
  const sendComment = async (turn: Turn, text: string) => {
    setCommenting(null);
    if (!turn.runId || !text.trim()) { patch(turn.id, old => ({ ...old, rated: 'closed' })); return; }
    try { await api.feedback(turn.runId, 'down', text.trim()); patch(turn.id, old => ({ ...old, rated: 'closed' })); }
    catch { setNote(words.feedbackFailed); }
  };

  const pending = turns.find(turn => turn.role === 'agent' && turn.runId && (turn.state === 'streaming' || turn.state === 'waiting'));
  /** the visitor's Stop. The page stops following and says so at once; the host is asked to stop the run, and where it cannot
   * be reached (the route not open behind a proxy, a lost connection) nothing more is said: the answer simply is not followed. */
  const stop = () => {
    if (!pending?.runId) return;
    abort.current?.abort();
    patch(pending.id, turn => ({ ...turn, state: 'stopped', text: '', endedAt: Date.now() }));
    setBusy(false);
    setNote('');
    void api.cancel(pending.runId);
  };
  /** A new conversation: the log is cleared and the next message carries a new conversation id. Nothing is asked of the person. */
  const restart = () => {
    abort.current?.abort();
    if (pending?.runId) void api.cancel(pending.runId);
    // the conversation that ends takes its files with it (the host deletes this visitor's files of that conversation)
    if (config.files) void api.forgetFiles(api.conversation());
    setAttached([]);
    api.newConversation();
    setTurns([]);
    setBusy(false);
    setNote('');
    setCommenting(null);
    setComment('');
  };

  // the field is one line until the visitor writes more: it grows with the text (up to its max-height in chat.css), and shrinks back when sent
  useLayoutEffect(() => {
    const node = field.current;
    if (!node) return;
    node.style.height = 'auto';
    // a hidden field (the widget's closed panel) measures 0: leave its height to the stylesheet then
    node.style.height = node.scrollHeight > 0 ? `${node.scrollHeight + node.offsetHeight - node.clientHeight}px` : '';
  }, [input]);
  const submit = () => {
    const text = input.trim();
    if (!text || busy) return;
    if (text.length > config.max_input_chars) { setNote(words.tooLong); return; }
    setInput('');
    const sent = attached;
    setAttached([]);
    void ask(text, sent);
  };
  const refusalWords: Record<AttachRefusal, string> = { too_large: words.fileTooLarge, refused: words.fileRefused, sign_in: words.fileSignIn,
    busy: words.fileBusy, failed: words.fileFailed };
  // the paperclip only for a visitor who may attach: an anonymous visitor of a signed-in-only agent is not offered one
  const files = attachableFiles(config.files, api.known);
  const attach = async (file: File | undefined) => {
    if (!file || !files || attaching) return;
    if (file.size > files.max_file_bytes) { setNote(words.fileTooLarge); return; }
    setAttaching(true); setNote('');
    try {
      const result = await api.attach(file);
      if (typeof result === 'string') setNote(refusalWords[result]);
      else setAttached(old => [...old, result]);
    } finally { setAttaching(false); }
  };
  const onKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); submit(); }
  };

  const status = busy ? (turns[turns.length - 1]?.state === 'waiting' ? words.waiting : words.working) : '';
  const starters = readStarters(config.starters, config.max_input_chars);   // only the agent's own: a page with none offers none
  const sending = busy && !pending;
  // The answers above the last "ended" line belong to an identity that has ended: the host would not take a rating for them.
  let lastEnded = -1;
  turns.forEach((turn, index) => { if (turn.role === 'ended') lastEnded = index; });
  const newest = turns.length - 1;   // the check-in is asked under the newest turn only, when it is a finished answer
  return <section className={`chat-surface chat-${variant}`} dir={direction} lang={language} aria-label={config.title}>
    <header className="chat-header">
      <span className="chat-avatar" aria-hidden="true">{initialOf(config.title)}</span>
      <h1 className="chat-title">{config.title}</h1>
      <div className="chat-header-actions">
        {turns.length > 0 && <button type="button" className="ui-button ui-button--quiet chat-new" disabled={sending} onClick={restart} title={words.newConversation}>
          <SquarePen aria-hidden="true" strokeWidth={1.75} /><span className="chat-new-label">{words.newConversation}</span></button>}
        {onClose && <button type="button" className="ui-button ui-button--quiet chat-close" onClick={onClose}>{words.close}</button>}
      </div>
    </header>
    <div className="chat-log" role="log" aria-label={words.messagesLabel} aria-live="polite" ref={log} onScroll={onScroll}>
      {turns.length === 0 && <div className="chat-welcome">
        <span className="chat-avatar chat-avatar--large" aria-hidden="true">{initialOf(config.title)}</span>
        <p className="chat-empty">{words.empty}</p>
        {starters.length > 0 && <ul className="chat-starters" aria-label={words.startersLabel}>
          {starters.map(text => <li key={text}><button type="button" className="ui-button chat-starter" dir="auto" disabled={busy} onClick={() => void ask(text)}>{text}</button></li>)}
        </ul>}
      </div>}
      <ol className="chat-turns">
        {turns.map((turn, index) => turn.role === 'ended' ? <li key={turn.id} className="chat-turn chat-turn--ended">
          <p className="chat-ended" role="note">{words.conversationEnded}</p>
        </li> : <li key={turn.id} className={`chat-turn chat-turn--${turn.role}`}>
          <span className="chat-who">{turn.role === 'you' ? words.you : words.agent}</span>
          {team && turn.role === 'agent' && (turn.state === 'done' || turn.state === 'stopped') && <StepsFold steps={turn.steps ?? []} startedAt={turn.startedAt} endedAt={turn.endedAt} words={words} language={language} />}
          <div className="chat-bubble" dir="auto" aria-busy={turn.role === 'agent' && pendingState(turn.state) ? 'true' : undefined}>
            {turn.role === 'you' ? <>
              <p className="chat-plain">{turn.text}</p>
              {turn.files && turn.files.length > 0 && <ul className="chat-files" aria-label={words.filesLabel}>
                {turn.files.map((name, at) => <li key={`${at}:${name}`} className="chat-file"><Paperclip aria-hidden="true" strokeWidth={1.75} /><bdi dir="auto">{name}</bdi></li>)}
              </ul>}
            </>
              : turn.state === 'failed' ? <>
                <p>{failedSentence(words, turn.failure, team)}</p>
                {team?.owner && team.settings && turn.failure && turn.failure !== 'unavailable' && <p className="chat-failed-action">{team.settings}</p>}
              </>
              : turn.state === 'stopped' ? <p className="chat-stopped">{words.stopped}</p>
              : pendingState(turn.state) ? <>
                <PendingProgress steps={turn.steps ?? []} startedAt={turn.startedAt} looking={turn.looking} compact={turn.text !== ''} words={words} language={language} />
                {turn.text !== '' && <StreamingMarkdown text={turn.text} />}
              </>
              : turn.text ? <StreamingMarkdown text={turn.text} /> : null}
          </div>
          {turn.role === 'agent' && turn.runId && turn.handoff && (turn.state === 'waiting' || turn.state === 'done') &&
            <HandoffLine api={api} runId={turn.runId} handoff={turn.handoff} words={words} variant={variant} turnId={turn.id}
              onSaved={() => patch(turn.id, old => old.handoff ? { ...old, handoff: { ...old.handoff, contact: 'given' } } : old)} />}
          {turn.role === 'agent' && turn.state === 'done' && turn.sources && turn.sources.length > 0 && <div className="chat-sources">
            <p className="chat-sources-title">{words.sources}</p>
            <ul className="chat-sources-list" aria-label={words.sources}>
              {turn.sources.map((source, index) => {
                const title = readableSourceTitle(source);
                // Each title is isolated (bdi): a Persian name with numbers in it keeps its order in either layout direction.
                return <li key={`${index}:${source.url ?? source.title}`} className="chat-source">
                  {source.url && /^https?:\/\//i.test(source.url)
                    ? <a href={source.url} target="_blank" rel="noopener noreferrer" className="chat-source-link" title={source.title}><Globe aria-hidden="true" strokeWidth={1.75} /><bdi dir="auto">{title}</bdi></a>
                    : <span className="chat-source-name" title={source.title}><FileText aria-hidden="true" strokeWidth={1.75} /><bdi dir="auto">{title}</bdi></span>}
                </li>;
              })}
            </ul>
          </div>}
          {turn.role === 'agent' && turn.state === 'done' && (turn.text || feedbackOn) && <div className="chat-actions">
            {turn.text && <CopyAnswer text={turn.text} words={words} />}
            {feedbackOn && turn.runId && turn.rated === undefined && index > lastEnded && <div role="group" aria-label={words.rateLabel} className="chat-rate-buttons">
              <button type="button" className="ui-button ui-button--quiet chat-thumb" onClick={() => void rate(turn, 'up')}><ThumbsUp aria-hidden="true" /> {words.helpful}</button>
              <button type="button" className="ui-button ui-button--quiet chat-thumb" onClick={() => void rate(turn, 'down')}><ThumbsDown aria-hidden="true" /> {words.notHelpful}</button>
            </div>}
          </div>}
          {feedbackOn && turn.role === 'agent' && turn.state === 'done' && turn.runId && turn.rated !== undefined && <div className="chat-rate">
            {commenting === turn.id ? <form className="chat-comment" onSubmit={event => { event.preventDefault(); void sendComment(turn, comment); }}>
              <label className="chat-comment-label" htmlFor={`chat-comment-${variant}-${turn.id}`}>{words.commentLabel}</label>
              <textarea id={`chat-comment-${variant}-${turn.id}`} dir="auto" rows={2} className="chat-input" maxLength={2000} value={comment} onChange={event => setComment(event.target.value)} />
              <div className="chat-comment-actions">
                <button type="submit" className="ui-button ui-button--primary" disabled={!comment.trim()}>{words.commentSend}</button>
                <button type="button" className="ui-button ui-button--quiet" onClick={() => void sendComment(turn, '')}>{words.commentSkip}</button>
              </div>
            </form> : <p className="chat-thanks" role="status">{words.thanks}</p>}
          </div>}
          {feedbackOn && turn.role === 'agent' && turn.state === 'done' && turn.runId && !turn.handoff && index === newest && index > lastEnded && turn.checked === undefined &&
            <div role="group" aria-label={words.checkinAsk} className="chat-checkin">
              <span className="chat-checkin-ask">{words.checkinAsk}</span>
              <button type="button" className="ui-button ui-button--quiet chat-thumb" onClick={() => void checkIn(turn, 'yes')}>{words.checkinYes}</button>
              <button type="button" className="ui-button ui-button--quiet chat-thumb" onClick={() => void checkIn(turn, 'no')}>{words.checkinNo}</button>
            </div>}
          {turn.checked === 'yes' || turn.checked === 'no' ? <p className="chat-thanks" role="status">{words.checkinThanks}</p> : null}
        </li>)}
      </ol>
    </div>
    <p className="chat-status" role="status">{status}</p>
    {note && <p className="chat-note" role="alert">{note}</p>}
    {attached.length > 0 && <ul className="chat-files chat-files--pending" aria-label={words.filesLabel}>
      {attached.map(file => <li key={file.ref} className="chat-file"><Paperclip aria-hidden="true" strokeWidth={1.75} /><bdi dir="auto">{file.name}</bdi>
        <button type="button" className="ui-button ui-button--quiet chat-file-remove" aria-label={`${words.removeFile} ${file.name}`}
          onClick={() => setAttached(old => old.filter(each => each.ref !== file.ref))}><X aria-hidden="true" strokeWidth={1.75} /></button></li>)}
    </ul>}
    <form className={`chat-composer${files ? ' chat-composer--files' : ''}`} onSubmit={event => { event.preventDefault(); submit(); }}>
      <label className="chat-label" htmlFor={`chat-input-${variant}`}>{words.inputLabel}</label>
      {files && <>
        <input ref={picker} type="file" hidden accept={files.types.map(type => `.${type}`).join(',')}
          onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; void attach(file); }} />
        <button type="button" className="ui-button ui-button--quiet chat-attach" title={attaching ? words.attaching : words.attach}
          aria-label={attaching ? words.attaching : words.attach} disabled={busy || attaching || attached.length >= files.max_files}
          onClick={() => picker.current?.click()}><Paperclip aria-hidden="true" strokeWidth={1.75} /></button>
      </>}
      <textarea id={`chat-input-${variant}`} ref={field} className="chat-input" dir="auto" rows={1} value={input} placeholder={words.placeholder}
        onChange={event => setInput(event.target.value)} onKeyDown={onKey} />
      {pending ? <button type="button" className="ui-button chat-send chat-stop" onClick={stop}><Square aria-hidden="true" strokeWidth={1.75} />{words.stop}</button>
        : <button type="submit" className="ui-button ui-button--primary chat-send" disabled={busy || !input.trim()}>
          {busy ? words.sending : words.send}
        </button>}
    </form>
    {feedbackOn && <p className="chat-notice">{words.feedbackNotice}</p>}
  </section>;
}
