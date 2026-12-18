import { GraduationCap } from 'lucide-react';
import { useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ApiFixError } from '../api/client';
import { importConversation, type ConversationSource } from '../api/conversationsClient';
import type { ConversationSourceState, StudioTurn } from '../api/generated';
import { Button, Field } from './ui/primitives';
import { useText } from '../i18n';

/**  (slice 8): "Teach the agent", the inbox's one action here (a secondary button: the page's primary is Go live in its header). The person picks an answer of this conversation and writes what
 * the agent should have said; their click posts it to the host's own import route (`…/conversations/{source}/{session}/import` with
 * `run_id` and `proper_answer`): the host takes the exchange from where the conversation is kept, never from the browser, and
 * records a raised answer, which becomes a test case (every fourth held out by ) and a fact the designer reads (and, for a
 * live agent, wakes it once a day). It is never a gate (invariant 1): it decides nothing about a build or Go live. Nothing is
 * sent to the designer from here; "Tell your designer now" only drafts a fixed sentence in its box, which the person sends or not. */

/** The answer the form starts on: the first with a thumbs down, else the first flagged, else the last (the host's own `_pick`). */
export function defaultAnswer(turns: readonly StudioTurn[]): string | null {
  const open = turns.filter(turn => turn.state === 'done' && !turn.review_state);
  for (const wanted of ['down', 'flag'] as const) {
    const found = open.find(turn => turn.ratings.some(rating => rating.rating === wanted));
    if (found) return found.run_id;
  }
  return open.at(-1)?.run_id ?? null;
}

type Result = { kind: 'done' | 'already' | 'failed'; text: string };

export function TeachAgent({ workspaceId, source, sessionId, turns, note, onAsk }: {
  workspaceId: string; source: ConversationSource; sessionId: string; turns: readonly StudioTurn[];
  note: (state: ConversationSourceState) => string; onAsk: (request: string) => void;
}) {
  const t = useText();
  const cache = useQueryClient();
  const open = turns.filter(turn => turn.state === 'done' && !turn.review_state);
  const [editing, setEditing] = useState(false);
  const [chosen, setChosen] = useState<string | null>(() => defaultAnswer(turns));
  const [right, setRight] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const running = useRef(false);
  const picked = open.find(turn => turn.run_id === chosen) ?? null;

  async function teach() {
    const answer = right.trim();
    if (running.current || !picked || !answer) return;
    running.current = true; setBusy(true); setResult(null);
    try {
      const outcome = await importConversation(workspaceId, source, sessionId, { run_id: picked.run_id, proper_answer: answer });
      if (outcome.kind === 'imported') {
        setResult({ kind: 'done', text: t('conversations.teach.done') });
        setEditing(false); setRight('');
      } else if (outcome.kind === 'already') setResult({ kind: 'already', text: t('conversations.teach.already') });
      else setResult({ kind: 'failed', text: note(outcome.state) });
      void cache.invalidateQueries({ queryKey: ['conversations'] });
      void cache.invalidateQueries({ queryKey: ['numbers'] });
    } catch (reason) {
      setResult({ kind: 'failed', text: reason instanceof ApiFixError && reason.status === 403 ? t('conversations.staffOnly') : t('conversations.teach.failed') });
    } finally { running.current = false; setBusy(false); }
  }

  if (!editing) return <div className="teach">
    <div className="teach-actions">
      <Button variant="secondary" disabled={open.length === 0} onClick={() => { setEditing(true); setResult(null); setChosen(defaultAnswer(turns)); }}>
        <GraduationCap aria-hidden="true" strokeWidth={1.75} />{t('conversations.teach.open')}</Button>
      {result?.kind === 'done' && <Button variant="quiet" onClick={() => onAsk(t('conversations.teach.request'))}>{t('conversations.teach.tell')}</Button>}
    </div>
    {open.length === 0 && <p className="conversations-note">{t('conversations.teach.none')}</p>}
    {result && <p role="status" className="conversations-note">{result.text}</p>}
  </div>;

  return <form className="teach teach-form" aria-label={t('conversations.teach.open')} onSubmit={event => { event.preventDefault(); void teach(); }}>
    <p className="conversations-label">{t('conversations.teach.intro')}</p>
    {open.length > 1 && <Field label={t('conversations.teach.which')}>{id =>
      <select id={id} value={chosen ?? ''} disabled={busy} onChange={event => setChosen(event.target.value)}>
        {open.map((turn, index) => <option key={turn.run_id} value={turn.run_id}>
          {t('conversations.teach.option', { n: index + 1, question: turn.question.slice(0, 60) })}</option>)}
      </select>}</Field>}
    {picked && <blockquote className="teach-quote">
      <p className="conversations-quote-label">{t('conversations.teach.itSaid')}</p>
      <p dir="auto" className="bidi-auto conversations-quote-text">{picked.answer}</p>
    </blockquote>}
    <Field label={t('conversations.teach.label')} hint={t('conversations.teach.hint')}>{(id, describedBy) =>
      <textarea id={id} aria-describedby={describedBy} dir="auto" className="bidi-auto" rows={3} maxLength={2000} value={right}
        disabled={busy} autoFocus onChange={event => setRight(event.target.value)} />}</Field>
    <div className="teach-actions">
      <Button type="submit" variant="primary" aria-busy={busy || undefined} disabled={busy || !right.trim() || !picked}>
        {busy ? t('conversations.teach.working') : t('conversations.teach.send')}</Button>
      <Button variant="quiet" disabled={busy} onClick={() => setEditing(false)}>{t('conversations.raise.cancel')}</Button>
    </div>
    {result && <p role="status" className="conversations-note">{result.text}</p>}
  </form>;
}
