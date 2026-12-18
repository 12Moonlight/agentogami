import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Check, Copy, ExternalLink, GitCompareArrows, Rocket } from 'lucide-react';
import { testOf } from '../../api/designerFlowClient';
import type { LiveView } from '../../api/goLiveClient';
import { readImprovementHistory } from '../../api/improvementClient';
import { useAuth } from '../../hooks/useAuth';
import { useText, type MessageKey } from '../../i18n';
import { builtState } from '../builtState';
import { builtTestWords, notRunLine } from '../gradedCounts';
import { useHostText, useNumber } from '../hostPhrases';
import { liveRefusal, LiveRefusalNote, routeLine, routeRefusedStart } from '../LivePanel';
import { keptNote } from '../liveErrorLine';
import { LiveReason } from '../LiveReason';
import { PublicLinkSwitch, TeamChatAccess } from '../LiveAccess';
import { useDesignerWorking } from '../StatusStrip';
import { useCurrentBuild } from '../versionName';
import { useGoLive, useGoLiveInHeader } from './useGoLive';
import { Badge, Button, IconTile } from '../ui/primitives';
import { useAgentLimits } from '../../hooks/useAgentLimits';
import { useLiveSlot } from '../../hooks/useLiveSlot';
import { LiveSlotNote } from '../LiveSlotNote';
import './cards.css';
import '../../chat/bidi.css';

/** Studio redesign slice 3: Go live and the new version, as one card in the conversation (plan 2.1; UXR I2, I3, G4). One state and one
 * button: a built version the person has not approved yet reads "Approve and go live", and that ONE click records both of the person's
 * confirmations, the approval of exactly this version and the Go live click, each through its own host route and each bound to the hash of
 * the version on this card (owner, 2026-11-29; invariants 1, 3 and 6). If the version changed meanwhile, the host refuses the old hash
 * (409) and the card redraws with the new one; a typed "yes, go live" or a message from the designer never reaches these routes.
 *
 * After the click the card says what the server does with it (starting, failed with Start again, stopped, or live with the chat link and
 * Copy) and folds to one line once the version serves. When an earlier version is live and a newer one is ready, the same card is
 * the new version: what changed, "Switch to version M" (the same Go live click on that exact hash) and "Keep version N" (folds it). */
/** `onAskTest`: the Tests panel's way to ask the designer for a first self-test (it fills the message box, the person sends it); without it
 * the card says what to do in words only. */
export function GoLiveCard({ workspaceId, onAskTest }: { workspaceId: string; onAskTest?: (request: string) => void }) {
  const t = useText();
  const num = useNumber();
  const host = useHostText();
  // the one click and Start again: the same action the agent page header's Go live menu uses (useGoLive)
  const action = useGoLive(workspaceId, { follow: true });
  const { card, spec, live, serving, improved, linkNotice, busy, error } = action;
  // in the agent page the header holds the one primary go-live control; this card's button is the same action, as a secondary
  const primary = useGoLiveInHeader() ? 'secondary' : 'primary';
  const build = useCurrentBuild(workspaceId);
  const limits = useAgentLimits(workspaceId);
  // the plan's live agents all in use by other agents: said in place of Go live or Start again, which the plan would refuse
  const slot = useLiveSlot(workspaceId);
  const history = useQuery({ queryKey: ['improvement-history', workspaceId], retry: false, enabled: improved,
    queryFn: ({ signal }) => readImprovementHistory(workspaceId, signal) });
  const designerWorking = useDesignerWorking(workspaceId);   // a hook: before any early return
  // "Keep version N": the person folds the offer for this exact version (this browser only; a newer version asks again).
  const keepKey = spec ? `agentogami:keep-version:${workspaceId}:${spec.spec_hash}` : '';
  const [kept, setKept] = useState(() => { try { return keepKey !== '' && localStorage.getItem(keepKey) === '1'; } catch { return false; } });
  useEffect(() => { try { setKept(keepKey !== '' && localStorage.getItem(keepKey) === '1'); } catch { setKept(false); } }, [keepKey]);
  // The one-time reveal: this page saw the version go from "on its way" to serving. "On its way" is read from the live view itself: the
  // review (which knows the click) arrives before the live view, so before that read an agent that has long been live looks the same as
  // one that has not started yet, and the first read would count as "just went live" on every load.
  const [revealed, setRevealed] = useState(false);
  const wasGoing = useRef(false);
  const liveNow = serving && live.data?.current === true;
  const liveRead = live.data !== undefined;
  useEffect(() => {
    if (card?.deliver.clicked && liveRead && !liveNow) wasGoing.current = true;
    else if (liveNow && wasGoing.current) { wasGoing.current = false; setRevealed(true); }
  }, [card?.deliver.clicked, liveRead, liveNow]);
  const [copied, setCopied] = useState(false);

  if (!card || !spec) return null;
  const n = build.number;
  const servedNumber = Number(live.data?.version?.version.match(/^v?(\d+)$/)?.[1] ?? NaN);
  const base = improved && Number.isFinite(servedNumber) ? servedNumber : null;

  function keep(value: boolean) {
    setKept(value);
    try { if (value) localStorage.setItem(keepKey, '1'); else localStorage.removeItem(keepKey); } catch { /* storage is optional */ }
  }

  const offServer = live.data?.configured === false;
  const refused = live.data?.route?.refused === true;
  // where the model calls will go, said before the click when the server serves this agent on its own managed model services
  const liveRoute = live.data?.route && !refused && (live.data.route.kind === 'direct' || live.data.route.managed === true) ? live.data.route : null;
  const managedNote = live.data?.route?.managed && !refused ? <p dir="auto" className="bidi-auto talk-card-meta">{t('live.route.managedNote')}</p> : null;
  const state = builtState(card, designerWorking);
  const test = testOf(card);
  const counts = test.passed !== null && test.of !== null ? { passed: test.passed, of: test.of } : null;
  // cases a limit stopped before their verdict are not graded: never "things to improve" to fix when no answer failed
  const builtLine = (kind: 'issues' | 'passed') => {
    const words = builtTestWords(kind, counts!.passed, counts!.of, card.gates?.failed ?? test.failed, test.ungraded);
    return t(words.key, Object.fromEntries(Object.entries(words.vars).map(([name, value]) => [name, num(value)])));
  };
  const testLine = state === 'improving' ? t('review.built.improving') : state === 'testing' ? t('review.built.testing') : state === 'finishing' ? t('review.built.finishing')
    : state === 'untested' ? t(onAskTest ? 'review.built.untestedAsk' : 'review.built.untested')
    : state === 'not_run' ? test.of !== null ? notRunLine(t, num, test.ungraded, test.of) : t('review.built.notTestable')
    : state === 'issues' && !counts ? t('review.built.issuesBare') : counts ? builtLine(state === 'issues' ? 'issues' : 'passed') : '';
  const errorLine = error && <p role="alert" dir="auto" className="bidi-auto talk-card-error">{error}</p>;
  // never tested: the designer writes the questions and runs the first self-test, so the action asks it (the same request as Advanced's)
  const askTest = state === 'untested' && onAskTest ? <div className="talk-card-actions">
    <Button variant="secondary" onClick={() => onAskTest(t('quality.improve.baselineRequest'))}>{t('quality.improve.testFirst')}</Button></div> : null;
  // a version that went live (or was asked to) without a first test: the same sentence and action under the live state, so the Tests
  // panel always has one way to the first self-test
  const askUntested = askTest ? <><p className="talk-card-meta" dir="auto">{t('review.built.untestedAsk')}</p>{askTest}</> : null;
  const version = (key: MessageKey, bare: MessageKey, value: number | null) => value !== null ? t(key, { n: num(value) }) : t(bare);

  // After the click: what the server does with it.
  if (card.deliver.clicked) {
    if (offServer) return <section className="talk-card" aria-label="Go live" data-state="requested">
      <header><IconTile icon={Rocket} /><div><h3>{t('review.goLiveRequestedOff')}</h3><p className="talk-card-meta">{t('review.goLiveOff')}</p></div></header></section>;
    // Proof round 2, bug 4: a team agent that needs one restart for its team chat says so here, with the restart (the strip jumps here)
    const needsRestart = live.data?.audience === 'internal' && live.data.team_chat === 'restart_needed';
    if (liveNow) return <section className="talk-card talk-card--done" aria-label="Go live" data-state="live" data-reveal={revealed || undefined}
      data-card={needsRestart ? 'golive' : undefined}>
      <p className="talk-card-line"><span className="live-dot" aria-hidden="true" /><strong>{version('card.golive.liveN', 'card.golive.liveBare', n)}</strong>
        {live.data?.chat_url && <><a href={live.data.chat_url} target="_blank" rel="noopener noreferrer" className="talk-card-link">{t('card.golive.chatPage')}
          <ExternalLink aria-hidden="true" strokeWidth={1.75} /></a>
          <Button variant="quiet" onClick={() => { void navigator.clipboard?.writeText(live.data!.chat_url!).then(() => setCopied(true), () => undefined); }}>
            {copied ? <Check aria-hidden="true" strokeWidth={1.75} /> : <Copy aria-hidden="true" strokeWidth={1.75} />}{copied ? t('card.golive.copied') : t('live.copy')}</Button></>}
        {/* a team agent's team chat; a public agent's link switch (turn it off beside the link, or on when it is off) */}
        {live.data?.audience === 'internal' && <TeamChatAccess workspaceId={workspaceId} view={live.data} compact />}
        {live.data?.audience === 'customer' && <PublicLinkSwitch workspaceId={workspaceId} view={live.data} compact />}</p>
      {keptNote(live.data) && <LiveReason view={live.data!} role="alert" className="talk-card-error" />}
      {/* where the model calls go stays said once live: a named route or the server's managed services (the live panel's Simple rule) */}
      {limits.perDay && <p className="talk-card-meta"><span>{t('buildcard.perDay')}</span>{' '}<bdi dir="ltr" translate="no">{limits.perDay}</bdi></p>}
      {liveRoute && <p className="talk-card-meta"><span>{t('live.route.label')}</span>{' '}<span dir="auto" className="bidi-auto">{routeLine(liveRoute, t)}</span></p>}
      {askUntested}
    </section>;
    const view = live.data;
    // Proof round 2, bug 4: before the live view is read (or when its read failed) the card does not know what the server did: it never
    // falls back to "going live · Go live requested" for an agent that may well be live; it says the read failed, with Try again.
    if (!view && !offServer) return live.isError ? <section className="talk-card" aria-label="Go live" data-state="unknown">
      <p role="status" className="talk-card-meta">{t('card.golive.unknown')}</p>
      <div className="talk-card-actions"><Button onClick={() => void live.refetch()}>{t('card.golive.retry')}</Button></div></section> : null;
    const coded = liveRefusal(view);     // a plan or capacity refusal: worded by its code, with its next step
    const refusedStart = view ? routeRefusedStart(view) || (view.status === 'failed' && coded !== null) : false;
    const failed = view?.status === 'failed' && !refusedStart;
    const startable = Boolean(view?.can_start && (view.status === 'failed' || view.status === 'stopped'));
    // stopped after it went live (the owner's Stop): one sentence and Start again, never "going live" with a "Stopped" tag
    const stopped = view?.status === 'stopped' && !refusedStart;
    if (stopped && view) return <section className="talk-card" aria-label="Go live" data-state="stopped" data-card={startable ? 'golive' : undefined}>
      {/* the header's state word already says "Stopped": the card says what that means and offers the one action */}
      <header><IconTile icon={Rocket} /><div><h3>{version('card.golive.stoppedN', 'card.golive.stoppedBare', n)}</h3>
        <p role="status" className="talk-card-meta">{t('card.golive.stoppedLine')}</p></div></header>
      {view.reason && <LiveReason view={view} />}
      {startable && (slot.full ? <LiveSlotNote slot={slot} />
        : <div className="talk-card-actions"><Button variant={primary} disabled={busy} onClick={() => void action.restart(view)}>{t('live.start')}</Button></div>)}
      {askUntested}
      {errorLine}
    </section>;
    return <section className="talk-card" aria-label="Go live" data-state={view?.status ?? 'requested'} data-card={startable ? 'golive' : undefined}>
      <header><IconTile icon={Rocket} /><div><h3>{version('card.golive.goingN', 'card.golive.goingBare', n)}</h3>
        <p role="status" className="talk-card-meta"><Badge mark tone={refusedStart ? 'warning' : failed ? 'danger' : 'neutral'}>
          {refusedStart ? t('live.status.refused') : view ? t(`live.status.${view.status}` as MessageKey) : t('review.goLiveRequested')}</Badge>
          {view?.step && view.status === 'starting' ? <> <span dir="auto" className="bidi-auto">{view.step}</span></> : null}</p></div></header>
      {view && (view.status === 'starting' || view.status === 'waiting') && <p className="talk-card-meta">{t('card.golive.usually')}</p>}
      {coded && view ? <LiveRefusalNote workspaceId={workspaceId} view={view} />
        : refusedStart ? <p role="status" dir="auto" className="bidi-auto">{t('live.route.refused')}</p>
        : view?.reason && <LiveReason view={view} role={failed ? 'alert' : undefined} />}
      {startable && view && (slot.full ? <LiveSlotNote slot={slot} />
        : <div className="talk-card-actions"><Button variant={primary} disabled={busy} onClick={() => void action.restart(view)}>{t('live.start')}</Button></div>)}
      {askUntested}
      {errorLine}
    </section>;
  }

  const ready = card.deliver.available || card.can_approve;
  if (!ready) {
    // Built, but neither Go live nor the approval is open: say why, with no button (the host's reasons, in the person's words).
    const reasons = [...new Set([...card.deliver.reasons, ...card.blockers].map(host.phrase))];
    return <section className="talk-card" aria-label="Go live" data-state="blocked">
      <header><IconTile icon={Rocket} /><div><h3>{version('card.golive.builtN', 'card.golive.builtBare', n)}</h3>
        {testLine && <p className="talk-card-meta" dir="auto">{testLine}</p>}</div></header>
      {askTest}
      {refused ? <p role="status" dir="auto" className="bidi-auto">{t('live.route.refused')}</p>
        : reasons.length > 0 && <ul className="talk-card-list" aria-label={t('card.golive.why')}>{reasons.map(reason => <li key={reason} dir="auto" className="bidi-auto">{reason}</li>)}</ul>}
    </section>;
  }

  const approved = card.approval.approved;
  if (improved) {
    const changes = (history.data?.versions ?? []).filter(block => block.version === null || (base !== null && block.version > base)).flatMap(block => block.changes).slice(0, 6);
    if (kept) return <section className="talk-card talk-card--done" aria-label="New version" data-state="kept">
      <p className="talk-card-line"><GitCompareArrows aria-hidden="true" strokeWidth={1.75} />
        <span>{base !== null ? t('card.version.keptN', { n: num(base) }) : t('card.version.keptBare')}</span>
        <Button variant="quiet" onClick={() => keep(false)}>{t('card.version.show')}</Button></p></section>;
    return <section className="talk-card talk-card--open" aria-label="New version" data-card="version" aria-busy={busy}>
      <header><IconTile icon={GitCompareArrows} /><div><h3>{version('card.version.readyN', 'card.version.readyBare', n)}</h3>
        <p className="talk-card-meta" dir="auto">{base !== null ? t('review.improved.live', { n: num(base) }) : t('review.improved.liveBare')}</p></div></header>
      {changes.length > 0 && <section aria-label="What changed"><h4>{base !== null ? t('agent.changed.title', { n: num(base) }) : t('agent.changed.titleBare')}</h4>
        <ul className="talk-card-list">{changes.map((change, index) => <li key={index} dir="auto" className="bidi-auto">{host.change(change.what)}</li>)}</ul></section>}
      {testLine && <p className="talk-card-meta" dir="auto">{testLine}</p>}
      {askTest}
      {managedNote}
      {refused ? <p role="status" dir="auto" className="bidi-auto">{t('live.route.refused')}</p>
        : <div className="talk-card-actions">
          <Button variant={primary} disabled={busy} onClick={() => void action.goLive(card)}><Rocket aria-hidden="true" strokeWidth={1.75} />
            {n !== null ? t(approved ? 'card.version.switchN' : 'card.version.approveSwitchN', { n: num(n) }) : t(approved ? 'card.version.switch' : 'card.version.approveSwitch')}</Button>
          <Button variant="quiet" disabled={busy} onClick={() => keep(true)}>{base !== null ? t('card.version.keepN', { n: num(base) }) : t('card.version.keep')}</Button></div>}
      {errorLine}
    </section>;
  }
  return <section className="talk-card talk-card--open" aria-label="Go live" data-card="golive" aria-busy={busy}>
    <header><IconTile icon={Rocket} /><div><h3>{version('card.golive.readyN', 'card.golive.readyBare', n)}</h3>
      {testLine && <p className="talk-card-meta" dir="auto">{testLine}</p>}</div></header>
    {askTest}
    <GoLiveGives view={live.data} linkNotice={linkNotice} />
    {offServer && <p className="talk-card-meta">{t('review.goLiveOffBefore')}</p>}
    {managedNote}
    {refused ? <p role="status" dir="auto" className="bidi-auto">{t('live.route.refused')}</p>
      : slot.full ? <LiveSlotNote slot={slot} />
      : <div className="talk-card-actions">
        <Button variant={primary} disabled={busy} onClick={() => void action.goLive(card)}><Rocket aria-hidden="true" strokeWidth={1.75} />
          {t(approved ? 'review.goLive' : 'card.golive.approveAndGo')}</Button>
        {!offServer && <span className="talk-card-meta">{t('card.golive.usually')}</span>}</div>}
    {errorLine}
  </section>;
}

/** What going live gives, per audience: a team agent's team chat; a public agent's page and chat box, on with Go live when the host
 * offers the notice (`linkNotice`: the click then carries it as the person's consent), else off until turned on. The Go live card and the
 * header's Go live menu show the same sentences before the same click. */
export function GoLiveGives({ view, linkNotice }: { view: LiveView | undefined; linkNotice: string | null }) {
  const t = useText();
  const teamOn = useAuth().team;   // the team chat is for the people the owner invites, too
  if (!view?.configured) return null;
  return view.audience === 'internal'
    ? view.team_chat === 'off' ? <p className="talk-card-meta">{t('live.team.off')}</p>
      : <ul className="talk-card-list" aria-label={t('card.golive.gives')}><li>{t(teamOn ? 'card.golive.givesTeamWithTeam' : 'card.golive.givesTeam')}</li><li>{t('card.golive.givesTeamOnly')}</li></ul>
    : <ul className="talk-card-list" aria-label={t('card.golive.gives')}><li>{t('card.golive.givesChat')}</li><li>{t('card.golive.givesWidget')}</li>
      <li data-notice={linkNotice ? 'public-link' : undefined}>{t(linkNotice ? 'card.golive.givesPublic' : 'card.golive.givesOff')}</li>
      {/* the approved design says its visitors attach documents, and the person has not chosen otherwise: they can from the start */}
      {view.uploads_by_design && <li data-notice="visitor-documents">{t('card.golive.givesDocuments')}</li>}</ul>;
}
