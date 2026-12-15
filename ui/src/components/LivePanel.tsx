import { BellOff, ExternalLink, Globe, MessageSquare } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { paymentNeededEvent, type PaymentNeeded, type PaymentNeededCode } from '../api/paymentNeeded';
import { readKnowledge } from '../api/knowledgeCardsClient';
import { liveNoticesClient } from '../api/liveNoticesClient';
import { readLive, startLive, stopLive, type LiveView, type PublicChat, type RouteView } from '../api/goLiveClient';
import { useApiAuthRevision } from '../hooks/useApiAuthRevision';
import { useViewMode } from '../store/viewMode';
import { useText, type MessageKey } from '../i18n';
import { Badge, Button, ConfirmDialog, Field, Loader } from './ui/primitives';
import { useCurrentBuild } from './versionName';
import { useHostText, useNumber } from './hostPhrases';
import { StartersForm } from './StartersForm';
import { UploadsForm } from './UploadsForm';
import { PublicLinkSwitch, TeamChatAccess } from './LiveAccess';
import { LiveReason } from './LiveReason';
import { StopAgentButton } from './StopAgentButton';
import { liveErrorLine } from './liveErrorLine';
import './SpecReviewCard.css';
import './LivePanel.css';
import '../chat/bidi.css';

/** one line on a live agent's page when the team is not emailed while it waits for them (a hand-off or a write's
 * approval), and where to switch that on. Staff only: the read is refused to anyone else, and then nothing is shown. */
function NoticesOffLine({ workspaceId }: { workspaceId: string }) {
  const t = useText();
  const read = useQuery({ queryKey: ['live-notices', workspaceId], queryFn: ({ signal }) => liveNoticesClient.read(workspaceId, signal),
    retry: false });
  if (!read.data || read.data.on) return null;
  return <p className="live-notices-off" role="note"><BellOff aria-hidden="true" strokeWidth={1.75} />{' '}
    {t('live.noticesOff')} <Link to="/inbox">{t('live.noticesOffLink')}</Link></p>;
}

/** One channel of the panel: a named article, or, inside the Use your agent tab (whose cards are the articles), a plain block. */
function Channel({ bare, label, children }: { bare: boolean; label: string; children: ReactNode }) {
  return bare ? <div className="live-channel">{children}</div> : <article className="live-channel" aria-label={label}>{children}</article>;
}

const MOVING = new Set(['starting', 'waiting', 'stopping']);
const UNPUBLISHED: Partial<Record<PublicChat, MessageKey>> = { restart_needed: 'agent.where.publicRestart', off: 'agent.where.publicOff',
  internal: 'agent.where.publicInternal' };

/** The live view of one workspace, shared by the review card (which hides its packaging note when the server serves agents). */
export function useLiveView(workspaceId: string, enabled = true) {
  const revision = useApiAuthRevision();
  return useQuery({ queryKey: ['golive', revision, workspaceId], enabled, retry: false,
    queryFn: ({ signal }) => readLive(workspaceId, signal),
    // While the server's deployer is working, asked again every 3 s (as the review card waits for its report); otherwise once.
    refetchInterval: current => (current.state.data && MOVING.has(current.state.data.status) ? 3000 : false) });
}

/** the Go live line, as a person reads it. The test service has no region and no name here; a direct route names its provider,
 * region, how firm the region is and the main model in words. A customer is never shown an exception's label, reason or card. */
/** Issue #134: the host writes a refusal before the serve (the route check) as the serve's `reason` in English, with `route.refused` set.
 * That is a refusal, not a failed serve: both cards read "Not started" and show the sentence once, in the person's language. A plan or
 * capacity refusal carries its own code (`liveRefusal`); a package refusal still reads as a failed serve with its own reason. */
export function routeRefusedStart(view: LiveView): boolean {
  return view.status === 'failed' && view.route?.refused === true && !view.refresh && /model route in a named region/.test(view.reason ?? '');
}

/** A Go live refusal the host names by a neutral code (`LiveView.refusal_code`): the plan's (the payment dialog's own codes) or the
 * server's capacity. Studio words it in the person's language and never shows the server's English sentence for it. */
type LiveRefusal = PaymentNeededCode | 'capacity';
const REFUSAL_WORDS: Record<LiveRefusal, MessageKey> = { plan_required: 'live.refused.plan', insufficient_credits: 'live.refused.credits',
  agent_paused: 'live.refused.credits', capacity: 'live.refused.capacity' };
export function liveRefusal(view: LiveView | undefined | null): LiveRefusal | null {
  const code = view?.refusal_code;
  return code === 'plan_required' || code === 'insufficient_credits' || code === 'capacity' ? code : null;
}
const shownDialogs = new Set<string>();   // one automatic payment dialog per refusal in this page's life, however many cards show it

/** The refusal's sentence, and for a plan refusal the payment dialog the click's own 402 opens: once by itself when the refusal is
 * first seen, and again from the button. A capacity refusal says the operator has been told and to try again shortly. */
export function LiveRefusalNote({ workspaceId, view }: { workspaceId: string; view: LiveView }) {
  const t = useText();
  const code = liveRefusal(view);
  const payment = code !== null && code !== 'capacity' ? code : null;
  const key = `${workspaceId}:${payment}:${view.version?.spec_hash ?? ''}`;
  useEffect(() => {
    if (!payment || shownDialogs.has(key)) return;
    shownDialogs.add(key);
    window.dispatchEvent(new CustomEvent<PaymentNeeded>(paymentNeededEvent, { detail: { code: payment } }));
  }, [payment, key]);
  if (!code) return null;
  return <div className="live-refusal" data-refusal={code}>
    <p role="alert" dir="auto" className="bidi-auto">{t(REFUSAL_WORDS[code])}{view.status === 'live' ? <> {t('live.refused.kept')}</> : null}</p>
    {payment && <Button variant="primary" onClick={() => window.dispatchEvent(new CustomEvent<PaymentNeeded>(paymentNeededEvent, { detail: { code: payment } }))}>
      {t('live.refused.plans')}</Button>}
  </div>;
}

export function routeLine(route: RouteView, t: ReturnType<typeof useText>): string {
  if (route.kind === 'gateway') return t(route.managed ? 'live.route.managed' : 'live.route.gateway');
  const main = route.models.main ?? Object.values(route.models)[0] ?? '';
  return t('live.route.direct', { provider: route.provider ?? '', region: route.region ?? '',
    scope: t(`live.route.scope.${route.scope ?? 'region'}` as MessageKey), model: main });
}

const TONE: Record<string, 'success' | 'danger' | 'warning' | 'neutral'> = {
  live: 'success', failed: 'danger', waiting: 'warning', starting: 'neutral', stopping: 'neutral', stopped: 'neutral',
  not_live: 'neutral', off: 'neutral' };

/**  (1): after Go live, the agent is served on this server with its own chat page. Everything shown is what the server's
 * deployer read back (status, address, public key); a secret is never shown, only the file on the server that keeps it. Stop and
 * Start are the client's own clicks; the brain has none of them. The package stays downloadable.
 *
 * Agent page track (brief 2026-10-23, design C): the same content as channel cards under "Where it works": the Chat page (live
 * state, link, Stop / Start again / Download), the Website widget (snippet, allowed websites, or "Not set up yet" with a button
 * that drafts a request to the brain), and Instagram as "Coming soon". The API is the Connect panel, drawn under these cards on the same tab. `goLive` is the Go live control for an agent that is
 * not live yet this panel links to the review card on the Agent tab, where Go live is, bound to the exact version (spec Q3 / * the one confirmation stays on the one screen; this panel adds no action and no second Go live button). */
export function LivePanel({ workspaceId, onAsk, part }: { workspaceId: string; onAsk?: (text: string) => void;
  /** `chat` or `widget`: only that channel's details, for the Use your agent tab, whose cards already show the chat link, its state, the public-link
   * switch, Stop and Start. Without it, both channels as one block. */
  part?: 'chat' | 'widget' }) {
  const t = useText();
  const num = useNumber();
  const host = useHostText();   // a host refusal (the export's) reads in the person's language
  const build = useCurrentBuild(workspaceId);
  const { advanced } = useViewMode();
  const revision = useApiAuthRevision();
  const cache = useQueryClient();
  const query = useLiveView(workspaceId);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [origin, setOrigin] = useState('');
  const [copied, setCopied] = useState(false);
  const [linkCopied, setLinkCopied] = useState(false);
  // Issue #80 gap 3: the refresh confirmation, and whether this person's own refresh has just finished (said once, until the next action).
  const [askRefresh, setAskRefresh] = useState(false);
  const [refreshed, setRefreshed] = useState(false);
  const view = query.data;
  // Issue #80 review: a document still being read (a selected or running ingest) is not in a refresh yet, so the panel and the confirmation say so.
  // Asked whenever a refresh is offered, "Try the refresh again" after a failure included, and again every 2 s while a job runs (the Documents card's
  // own interval). A selection that was never consumed stays `selected` for good, so the words do not promise it will finish and the button is
  // never disabled by it.
  const offersRefresh = view?.can_refresh === true || ((view?.refresh === 'reverted' || view?.refresh === 'mixed') && view.can_start);
  const knowledge = useQuery({ queryKey: ['designer-knowledge', revision, workspaceId], retry: false, enabled: offersRefresh,
    queryFn: ({ signal }) => readKnowledge(workspaceId, signal),
    refetchInterval: current => (current.state.data?.jobs.some(job => job.state === 'selected' || job.state === 'running') ? 2000 : false) });
  const reading = knowledge.data?.jobs.some(job => job.state === 'selected' || job.state === 'running') === true;
  if (query.isPending) return <Loader label={t('agent.where.loading')} />;
  if (!view && query.isError) return <div role="alert"><p>{t('agent.where.error')}</p><Button onClick={() => void query.refetch()}>{t('agent.where.retry')}</Button></div>;

  async function act(name: string, action: () => Promise<LiveView | void>): Promise<boolean> {
    setBusy(name); setError('');
    try {
      const next = await action();
      if (next) cache.setQueryData(['golive', revision, workspaceId], next);
      void cache.invalidateQueries({ queryKey: ['connect', revision, workspaceId] });   // the API and MCP cards follow a start or a stop at once
      return true;
    } catch (reason) {
      setError(liveErrorLine(reason, t('live.error')));
      void cache.invalidateQueries({ queryKey: ['golive', revision, workspaceId] });
      return false;
    } finally { setBusy(''); }
  }
  async function refreshKnowledge() {
    if (!view) return;
    try {
      cache.setQueryData(['golive', revision, workspaceId], await startLive(workspaceId, view.allowed_origins, { refresh: true }));
      setRefreshed(true);
    } catch (reason) {
      void cache.invalidateQueries({ queryKey: ['golive', revision, workspaceId] });
      const line = liveErrorLine(reason, t('live.error'));
      if (!line) { setAskRefresh(false); return; }   // the payment dialog answers it; the panel stays as it was
      throw new Error(line);
    }
  }
  const served = Boolean(view && view.configured);
  // A refresh of the live build is not "Going live failed" or a fresh start: the badge says what it is.
  const status = !view ? '' : view.refresh === 'reverted' || view.refresh === 'mixed' ? t('live.refresh.badgeFailed') : view.refresh === 'running' && view.status === 'starting'
    ? t('live.refresh.badgeRunning') : routeRefusedStart(view) || (view.status === 'failed' && liveRefusal(view)) ? t('live.status.refused')
    // Re-score item 9: a customer agent whose public link is off answers no one yet: "Ready · public link off", not "Live"
    : view.status === 'live' && view.audience === 'customer' && view.public_link === 'off' ? t('live.status.readyLinkOff')
    : t(`live.status.${view.status}` as MessageKey);
  const linkOff = view?.status === 'live' && view.audience === 'customer' && view.public_link === 'off';
  const live = view?.status === 'live';
  // While a refresh runs (or failed and the previous version serves again) the agent still answers: the link, the widget and the
  // knowledge line stay (Issue #80 review; the public gateway keeps forwarding while the containers restart).
  const answering = live || Boolean(view?.refresh);
  // why a live agent has no public chat page or widget on this platform (hosts/golive.py `public_chat`); one sentence, both cards
  // a public link the client has not turned on is not "unpublished": the switch below says what turning it on means
  const reason = answering && view && !view.chat_url && view.public_chat && view.public_link !== 'off' ? UNPUBLISHED[view.public_chat] : undefined;
  const unpublished = reason ? t(reason) : undefined;
  const startersOpen = Boolean(view && view.audience === 'customer' && view.current
    && ((live && view.snippet && !unpublished) || (view.status === 'failed' && view.can_start)));
  const [before, after] = t('live.sessionNote', { header: '\uE000' }).split('\uE000');   // the header name is one unbroken left-to-right word
  const header = <bdi dir="ltr" className="live-nowrap">X-Agentogami-Session</bdi>;
  // In a part, the card above it on the Use your agent tab shows what the details would repeat.
  const bare = part !== undefined;
  const cardShows = part === 'chat';
  return <section className="live-panel live-channels" aria-label="Your live agent" aria-busy={busy !== '' || (view ? MOVING.has(view.status) : false)}>
    {!bare && <h3>{t('live.title')}</h3>}
    {!bare && <p className="live-channels-intro">{t('agent.where.intro')}</p>}
    <div className="live-channel-grid" data-part={part}>
      {part !== 'widget' && <Channel bare={bare} label={t('agent.where.chat')}>
        {!bare && <h4><MessageSquare aria-hidden="true" strokeWidth={1.75} />{t('agent.where.chat')}</h4>}
        {view && served ? <>
          {!cardShows && <p role="status"><Badge mark tone={linkOff ? 'neutral' : TONE[view.status] ?? 'neutral'}>{status}</Badge>
            {view.step && view.status === 'starting' ? <> <span dir="auto" className="bidi-auto">{view.step}</span></> : null}
            {view.version ? <> · {view.current ? t('live.thisVersion') : t('live.earlierVersion')}</> : null}</p>}
          {/*  (B): the first chat failed because the AI provider refused the agent's account or key: said in the person's language */}
          {view.status === 'failed' && view.failure_reason === 'provider_auth' && <p role="alert">{t('live.failed.providerAuth')}</p>}
          {view.status === 'failed' && (view.failure_reason === 'byok_key_unavailable' || view.failure_reason === 'model_settings_refused')
            && <p role="alert">{t(view.failure_reason === 'byok_key_unavailable' ? 'live.failed.ownKey' : 'live.failed.modelSettings')}{' '}
              <Link to="/settings/models">{t('models.title')}</Link></p>}
          {liveRefusal(view) ? <LiveRefusalNote workspaceId={workspaceId} view={view} />
            : view.reason && !routeRefusedStart(view) && <LiveReason view={view} role={view.status === 'failed' ? 'alert' : undefined} />}
          {answering && view.local && <p>{t('live.local')}</p>}
          {/* Re-score item 9 (amends ): the test service's line ("no region") tells a client nothing, so the Simple view shows
              only a named route (provider and region: where their data goes); Advanced shows both. */}
          {/* the server's managed model services are where a client's data goes too, so that line shows in both views */}
          {answering && view.route && !view.route.refused && (advanced || view.route.kind === 'direct' || view.route.managed === true) && <p className="live-route"><span>{t('live.route.label')}</span>{' '}
            <span dir="auto" className="bidi-auto">{routeLine(view.route, t)}</span></p>}
          {/* an exception's label, reason and card are the operator's: the host sends them only to that scope, and Advanced shows them. */}
          {answering && advanced && view.route?.exception && <p dir="auto" className="live-route-exception bidi-auto">
            {t('live.route.exception', { label: view.route.exception.label, card: view.route.exception.card, reason: view.route.exception.reason })}</p>}
          {!answering && view.route?.refused && <p role="status" dir="auto" className="bidi-auto">{t('live.route.refused')}</p>}
          {!answering && view.route?.managed && !view.route.refused && <p dir="auto" className="bidi-auto">{t('live.route.managedNote')}</p>}
          {!cardShows && answering && view.chat_url && <><p>{t('live.chat')} <a href={view.chat_url} target="_blank" rel="noopener noreferrer" dir="ltr">{view.chat_url}</a></p>
            <div className="spec-review-actions">
              <a className="ui-button ui-button--secondary" href={view.chat_url} target="_blank" rel="noopener noreferrer">
                <ExternalLink aria-hidden="true" strokeWidth={1.75} />{t('agent.where.openChat')}</a>
              <Button variant="quiet" onClick={() => { void navigator.clipboard?.writeText(view.chat_url!).then(() => setLinkCopied(true)); }}>
                {linkCopied ? t('agent.where.linkCopied') : t('agent.where.copyLink')}</Button></div></>}
          {/* the team agent's sentence is said once, by its team chat block below */}
          {unpublished && !(view.public_chat === 'internal' && view.audience === 'internal' && view.team_chat) && <p>{unpublished}</p>}
          {!cardShows && answering && view.audience === 'internal' && <TeamChatAccess workspaceId={workspaceId} view={view} />}
          {!cardShows && answering && view.audience === 'customer' && <PublicLinkSwitch workspaceId={workspaceId} view={view} />}
          {!cardShows && answering && !view.chat_url && view.api_url && <p>{t('live.api')} <code dir="ltr">{view.api_url}</code></p>}
          {live && view.knowledge_chunks !== null && <p>{t('live.knowledge', { n: view.knowledge_chunks })}</p>}
          {live && <NoticesOffLine workspaceId={workspaceId} />}
          {view.refresh === 'running' && <p role="status" dir="auto" className="bidi-auto">{t('live.refresh.running')}</p>}
          {view.refresh === 'reverted' && <p role="alert" dir="auto" className="bidi-auto">{t('live.refresh.reverted')}</p>}
          {view.refresh === 'mixed' && <p role="alert" dir="auto" className="bidi-auto">{t('live.refresh.mixed')}</p>}
          {refreshed && live && !view.refresh && <p role="status">{t('live.refresh.done')}</p>}
          {view.can_refresh && <p>{t('live.refresh.hint')}</p>}
          {offersRefresh && reading && <p role="status">{t('live.refresh.reading')}</p>}
          {/*  privacy: where the server keeps its secret files is for the owner or operator (Advanced). The client is told who to ask. */}
          {answering && advanced && view.signed_identity && view.identity_secret_file && <p>{t('live.identity')} <code dir="ltr">{view.identity_secret_file}</code></p>}
          {answering && advanced && view.staff_token_file && <p>{t('live.staff')} <code dir="ltr">{view.staff_token_file}</code></p>}
          {/* Round-3 review: the host sends the paths only to the operator, so a client sees who to ask in either view. */}
          {answering && !(advanced && (view.identity_secret_file || view.staff_token_file)) && <p className="live-advanced-note">{t('live.advancedNote')}</p>}
          {!cardShows && !live && view.status === 'not_live' && <p>{build.number !== null ? t('agent.where.chatNotVersion', { n: num(build.number) }) : t('agent.where.chatNot')}</p>}
          {!cardShows && !live && view.status === 'not_live' && <p><Link to={`/workspaces/${encodeURIComponent(workspaceId)}/agent/design`}>{t('agent.where.review')}</Link></p>}
          <div className="spec-review-actions">
            {!cardShows && view.can_stop && <StopAgentButton disabled={busy !== ''} onStop={() => act('stop', () => stopLive(workspaceId))} />}
            {(view.can_refresh || ((view.refresh === 'reverted' || view.refresh === 'mixed') && view.can_start)) && <Button variant="primary" disabled={busy !== ''}
              onClick={() => { setRefreshed(false); setAskRefresh(true); }}>{t(view.can_refresh ? 'live.refresh' : 'live.refresh.again')}</Button>}
            {!cardShows && view.can_start && view.refresh !== 'reverted' && view.refresh !== 'mixed' && <Button variant="primary" disabled={busy !== ''} onClick={() => void act('start', () => startLive(workspaceId, view.allowed_origins))}>{t('live.start')}</Button>}
          </div></>
          : <>{!cardShows && <p role="status"><Badge>{t('live.status.off')}</Badge></p>}<p>{t('agent.where.unavailable')}</p></>}
      </Channel>}
      {part !== 'chat' && <Channel bare={bare} label={t('agent.where.widget')}>
        {!bare && <h4><Globe aria-hidden="true" strokeWidth={1.75} />{t('agent.where.widget')}</h4>}
        {view && answering && view.snippet ? <>
          <div role="group" aria-label="Embed snippet">
            <p>{t('live.snippet')}</p>
            <pre dir="ltr" className="live-snippet"><code>{view.snippet}</code></pre>
            <Button onClick={() => { void navigator.clipboard?.writeText(view.snippet!).then(() => setCopied(true)); }}>
              {copied ? t('live.copied') : t('live.copy')}</Button></div>
          <p>{t('live.siteFirst')}</p>
          {view.allowed_origins.length > 0 && <p>{t('live.websites')} <span dir="ltr">{view.allowed_origins.join(', ')}</span></p>}
          {view.audience === 'customer' && view.current && view.refresh !== 'running' && <form className="spec-review-actions" aria-label="Allow a website"
            onSubmit={event => { event.preventDefault(); if (origin.trim()) void act('origin', () => startLive(workspaceId, [...view.allowed_origins, origin.trim()]).then(next => { setOrigin(''); return next; })); }}>
            <Field label={t('live.allow')} hint={t('live.allowHint')}>{(id, hint) =>
              <input id={id} aria-describedby={hint} dir="ltr" type="url" value={origin} onChange={event => setOrigin(event.target.value)} />}</Field>
            <Button type="submit" disabled={busy !== '' || origin.trim() === ''}>{t('live.allowButton')}</Button></form>}
</>
          : unpublished ? <p>{unpublished}</p>
          : view && answering && view.public_link === 'off' ? <p>{t('live.public.widgetOff')}</p>
          : view?.status === 'stopped' ? <p>{t('use.widget.stopped')}</p>
          : <><p>{t('agent.where.widgetNone')}</p>
            {onAsk && <div className="spec-review-actions"><Button onClick={() => onAsk(t('agent.where.widgetRequest'))}>{t('agent.where.widgetAsk')}</Button></div>}</>}
        {/* shown while live, and after a failed Start (so a list that failed can be changed or cleared); hidden while it starts. */}
        {startersOpen && <StartersForm saved={view?.starters ?? []} busy={busy !== ''}
          onSave={items => act('starters', () => startLive(workspaceId, view!.allowed_origins, { starters: items }))} />}
        {startersOpen && view?.uploads !== undefined && <UploadsForm saved={view.uploads} signedIdentity={view.signed_identity} busy={busy !== ''}
          onSave={choice => act('uploads', () => startLive(workspaceId, view.allowed_origins, { uploads: choice }))} />}
      </Channel>}
    </div>
    {live && advanced && <p className="live-session-note">{before}{header}{after}</p>}
    {error && <p role="alert" dir="auto" className="bidi-auto">{host.phrase(error)}</p>}
    <ConfirmDialog open={askRefresh} title={t('live.refresh.title')} description={`${t('live.refresh.body')}${reading ? ` ${t('live.refresh.reading')}` : ''}`} confirmLabel={t('live.refresh.confirm')}
      onClose={() => setAskRefresh(false)} onConfirm={refreshKnowledge} />
  </section>;
}
