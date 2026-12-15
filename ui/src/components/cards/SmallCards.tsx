import { gradedCounts } from '../gradedCounts';
import { ungradedOf, ungradedWords } from '../testWords';
import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, Check, FileText, GitCompareArrows, Hammer, KeyRound, LifeBuoy, MessageCircleQuestion, Rocket, type LucideIcon } from 'lucide-react';
import { ApiFixError, getApiAuthRevision } from '../../api/client';
import { readReview, skipSource } from '../../api/designerFlowClient';
import { useApiAuthRevision } from '../../hooks/useApiAuthRevision';
import { useText, type MessageKey } from '../../i18n';
import { jumpToCard } from '../cardJump';
import { useHostText } from '../hostPhrases';
import { openCards, type StripFacts, type Target } from '../nextStep';
import { reviewInterval, useStripFacts } from '../StatusStrip';
import { nameRefs } from '../SpecReviewCard';
import { useLanguage } from '../../i18n';
import { Badge, Button, IconTile } from '../ui/primitives';
import './cards.css';
import '../../chat/bidi.css';

/** Studio redesign slice 3: the review card's two remaining asks, moved into the conversation. A first draft the person can ask for, and
 * the sources they named that still wait, each with its own Skip (the host's waive route, the person's click). A connection's key itself is
 * entered on its key card in the conversation, which carries that source's Skip (one key, one card).
 * Proof round 2, bug 7b: "Ask the designer to build this draft" sends that request on the person's click (Studio's own sentence, marked
 * as the platform's words); it never pre-fills the box for a second press. It waits while the designer works. */
export function DraftCard({ workspaceId, onAsk, ready }: { workspaceId: string; onAsk: (text: string) => Promise<void>; ready: boolean }) {
  const t = useText();
  const revision = useApiAuthRevision();
  const review = useQuery({ queryKey: ['designer-review', revision, workspaceId], retry: false, queryFn: ({ signal }) => readReview(workspaceId, signal),
    refetchInterval: current => reviewInterval(current.state.data) });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [sent, setSent] = useState(false);
  const draft = review.data && !review.data.spec ? review.data.draft : null;
  if (!draft) return null;
  async function ask() {
    if (busy || sent) return;
    setBusy(true); setError('');
    try { await onAsk(t('review.draft.request')); setSent(true); }
    catch (reason) { setError(reason instanceof Error && reason.message ? reason.message : t('review.error.confirm')); }
    finally { setBusy(false); }
  }
  return <section className="talk-card" aria-label="A first draft to try">
    <header><IconTile icon={FileText} /><div><h3>{t('review.draft.title')}</h3></div></header>
    <ul className="talk-card-list">{draft.report.map(line => <li key={line} dir="auto" className="bidi-auto">{line}</li>)}</ul>
    {draft.untested.length > 0 && <><p className="talk-card-meta">{t('review.draft.notDone')}</p>
      <ul className="talk-card-list">{draft.untested.map(line => <li key={line} dir="auto" className="bidi-auto">{line}</li>)}</ul></>}
    {!sent && <div className="talk-card-actions"><Button disabled={!ready || busy} aria-busy={busy || undefined} onClick={() => void ask()}>{t('review.draft.ask')}</Button></div>}
    {error && <p role="alert" className="talk-card-error">{error}</p>}
  </section>;
}

/** The person's Skip of one source they named (the host's waive route; a retry is the same click). */
function useSkip(workspaceId: string) {
  const t = useText();
  const revision = useApiAuthRevision();
  const cache = useQueryClient();
  const queryKey = ['designer-review', revision, workspaceId] as const;
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const inFlight = useRef(false);
  async function skip(key: string) {
    if (inFlight.current) return;
    const started = getApiAuthRevision();
    inFlight.current = true; setBusy(key); setError('');
    try { const next = await skipSource(workspaceId, key); if (started === getApiAuthRevision()) cache.setQueryData(queryKey, next); }
    catch (reason) { setError(reason instanceof ApiFixError && reason.status === 409 ? t('review.error.changed') : t('review.error.confirm')); void cache.invalidateQueries({ queryKey }); }
    finally { inFlight.current = false; setBusy(''); }
  }
  return { busy, error, skip };
}

/** Re-score item 5: the Skip of the source a key card asks for, on that key card (secondary to Save the key). Nothing when the source does
 * not wait (already given, skipped, or not one the review names). */
export function KeySkip({ workspaceId, sourceKey }: { workspaceId: string; sourceKey: string }) {
  const t = useText();
  const host = useHostText();
  const revision = useApiAuthRevision();
  const review = useQuery({ queryKey: ['designer-review', revision, workspaceId], retry: false, queryFn: ({ signal }) => readReview(workspaceId, signal),
    refetchInterval: current => reviewInterval(current.state.data) });
  const { busy, error, skip } = useSkip(workspaceId);
  const source = review.data?.sources.find(item => item.key === sourceKey && item.state === 'pending');
  if (!source) return null;
  const name = source.service ?? t('review.source.connection');
  return <>
    <Button variant="quiet" disabled={busy !== ''} onClick={() => void skip(source.key)}>{t('review.source.skip', { key: host.name(name) })}</Button>
    {error && <p role="alert" className="talk-card-error">{error}</p>}
  </>;
}

export function SourcesCard({ workspaceId, keyCards }: { workspaceId: string; keyCards: ReadonlySet<string> }) {
  const t = useText();
  const host = useHostText();
  const { language } = useLanguage();
  const revision = useApiAuthRevision();
  const review = useQuery({ queryKey: ['designer-review', revision, workspaceId], retry: false, queryFn: ({ signal }) => readReview(workspaceId, signal),
    refetchInterval: current => reviewInterval(current.state.data) });
  const { busy, error, skip } = useSkip(workspaceId);
  // Re-score item 5: a connection with its own key card in the conversation is that card (Save the key, or Skip); this card lists the rest.
  const waiting = (review.data?.sources ?? []).filter(item => item.state === 'pending' && !(item.kind === 'connection' && keyCards.has(item.key)));
  if (waiting.length === 0) return null;
  // The strip's jump comes here for a connection that has no key card of its own.
  const unkeyed = waiting.some(item => item.kind === 'connection');
  // What still waits, in the host's words in the person's language, a connection named by its card (never its credential ref).
  const refs = (review.data?.sources ?? []).filter(item => item.kind === 'connection').map(item => [item.key, item.service ?? t('review.source.connection')] as const);
  const said = [...new Set((review.data?.blockers ?? []).map(text => nameRefs(host.phrase(text), refs, language)))];
  return <section className="talk-card" aria-label="Sources you named" data-card={unkeyed ? 'key' : undefined}>
    <header><IconTile icon={KeyRound} /><div><h3>{t('card.sources.title')}</h3><p className="talk-card-meta">{t('card.sources.note')}</p></div></header>
    <ul className="talk-card-rows">{waiting.map(item => {
      const name = item.kind === 'connection' ? (item.service ?? t('review.source.connection')) : host.phrase(item.key);
      return <li key={item.key}><span dir="auto" className="bidi-auto">{name}</span> <Badge mark tone="warning">{t('review.source.waiting')}</Badge>
        <Button variant="quiet" disabled={busy !== ''} onClick={() => void skip(item.key)}>{t('review.source.skip', { key: host.name(name) })}</Button></li>;
    })}</ul>
    {said.length > 0 && <ul className="talk-card-list" aria-label={t('card.sources.waits')}>{said.map(line => <li key={line} dir="auto" className="bidi-auto">{line}</li>)}</ul>}
    {error && <p role="alert" className="talk-card-error">{error}</p>}
  </section>;
}

const DOCK_WORDS: Record<Target, MessageKey> = { build: 'dock.build', question: 'dock.question', key: 'dock.key', pages: 'dock.pages',
  golive: 'dock.golive', version: 'dock.version', trouble: 'dock.trouble' };

/** The "Needs you" dock above the message box: every card that waits for the person, as a chip that jumps to it. A chip decides nothing;
 * the click on the card does. Nothing is drawn when nothing waits. */
const DOCK_ICONS: Record<Target, LucideIcon> = { build: Hammer, question: MessageCircleQuestion, key: KeyRound, pages: FileText,
  golive: Rocket, version: GitCompareArrows, trouble: LifeBuoy };

/** A dock row's words: the key by its service's name, and an approval by what it is (only the build card says "build"). */
function useDockWords(facts: StripFacts) {
  const t = useText();
  return (target: Target) => target === 'key' && facts.key ? t('dock.keyFor', { name: facts.key })
    : target === 'build' && facts.approval === 'other' ? t('dock.ask')
    : target === 'golive' && facts.teamRestart && facts.live?.status === 'live' ? t('dock.restart')
    // the plan's live agents are in use: the card says why and the two ways forward, never a Go live that ends in a refusal
    : target === 'golive' && facts.slotFull ? t('dock.slotFull')
    // a stopped agent's card offers Start again, never "Go live" (it went live before)
    : target === 'golive' && facts.live?.status === 'stopped' ? t('strip.do.startAgain') : t(DOCK_WORDS[target]);
}

/** Look C (the owner's pick, 2026-11-29): the "Needs you" dock beside the conversation on a wide screen, every open card as a row that
 * jumps to it, then what is done, from the same platform facts as the strip (never the designer's words). A row decides nothing. */
export function NeedsSide({ workspaceId }: { workspaceId: string }) {
  const t = useText();
  const facts = useStripFacts(workspaceId);
  const open = openCards(facts);
  const dockWords = useDockWords(facts);
  const built = facts.built;
  const test = built?.test;
  const dockLine = (words: { key: string; vars: Record<string, number> }) => t(words.key as MessageKey, words.vars);
  const done = [
    facts.read !== null && facts.read > 0 ? t(facts.read === 1 ? 'dock.done.readOne' : 'dock.done.read', { n: facts.read }) : null,
    built ? (built.version !== null ? t('dock.done.builtN', { n: built.version }) : t('dock.done.built')) : null,
    built?.approved ? t('dock.done.approved') : null,
    test && test.passed !== null && test.of !== null && (test.state === 'passed' || test.state === 'issues')
      && ungradedOf({ passed: test.passed, of: test.of, failed: test.failed, ungraded: test.ungraded }) !== null
      ? dockLine(ungradedWords(ungradedOf({ passed: test.passed, of: test.of, failed: test.failed, ungraded: test.ungraded })!, test.of, 'dock'))
      : test && test.passed !== null && test.of !== null && (test.state === 'passed' || test.state === 'issues')
      ? (graded => graded.notGraded > 0 ? t('dock.done.testedGraded', { passed: test.passed!, graded: graded.graded, n: graded.notGraded })
        : t('dock.done.tested', { passed: test.passed!, of: test.of! }))(gradedCounts(test.passed, test.of, test.failed))
      : test?.state === 'not_run' ? test.of !== null ? dockLine(ungradedWords(test.ungraded ?? 'could_not_run', test.of, 'dock')) : t('dock.done.notTestable') : null,
    facts.live?.status === 'live' ? (facts.live.version !== null ? t('dock.done.liveN', { n: facts.live.version }) : t('dock.done.live')) : null,
  ].filter((line): line is string => line !== null);
  return <nav className="needs-side" aria-label="Needs you">
    <h3>{t('dock.label')}</h3>
    {open.length === 0 ? <p className="needs-side-calm">{t('dock.nothing')}</p>
      : <ul className="needs-side-rows">{open.map(target => { const Icon = DOCK_ICONS[target];
        return <li key={target}><a href={`#card-${target}`} className="needs-side-row" onClick={event => { event.preventDefault(); jumpToCard(target); }}>
          <Icon aria-hidden="true" strokeWidth={1.75} /><span>{dockWords(target)}</span>
          <ArrowRight aria-hidden="true" strokeWidth={1.75} className="needs-side-arrow" /></a></li>; })}</ul>}
    {done.length > 0 && <><h3>{t('dock.doneTitle')}</h3>
      <ul className="needs-side-done">{done.map(line => <li key={line}><Check aria-hidden="true" strokeWidth={1.75} /><span>{line}</span></li>)}</ul></>}
  </nav>;
}

export function NeedsDock({ workspaceId }: { workspaceId: string }) {
  const t = useText();
  const facts = useStripFacts(workspaceId);
  const open = openCards(facts);
  const dockWords = useDockWords(facts);
  if (open.length === 0) return null;
  return <nav className="needs-dock" aria-label="Needs you">
    <span className="needs-dock-label">{t('dock.label')}</span>
    {open.map(target => <a key={target} href={`#card-${target}`} className="needs-dock-chip" onClick={event => { event.preventDefault(); jumpToCard(target); }}>
      {dockWords(target)}<ArrowRight aria-hidden="true" strokeWidth={1.75} /></a>)}
  </nav>;
}
