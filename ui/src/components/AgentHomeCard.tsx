import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { getApiAuthRevision } from '../api/client';
import { homeClient } from '../api/homeClient';
import type { AgentNext, Cost, HomeAgent } from '../api/generated';
import { stateOf, type StateWord } from './nextStep';
import { useApiAuthRevision } from '../hooks/useApiAuthRevision';
import { useAuth } from '../hooks/useAuth';
import { useLiveSlot } from '../hooks/useLiveSlot';
import { Badge, Button, Card } from './ui/primitives';
import { useText, type MessageKey } from '../i18n';
import { shownAgentName } from '../hooks/agentName';
import { CopyAgentDialog } from './CopyAgentDialog';
import { money } from './money';
import { useViewMode } from '../store/viewMode';
import '../chat/bidi.css';
import './AgentHomeCard.css';

function cost(value: Cost) { return money(value.amount, value.currency); }

// Ported with changes from hermes-agent@0a374d167
// apps/desktop/src/app/chat/session-status-dot.tsx:DOT_VARIANTS/SessionStatusDot.
// The host picked one state; static color/fill plus words never imply activity.
// The words are the message file's (home.status.*); the host's state picks which one.

/** Slice 7 (plan section 2.5): a living card. Beside the state word it shows one fact and a "needs you" mark, both from platform
 * reads the page passes in: `weekly` is a live agent's conversations this week (the digest's measured number, null when not measured),
 * `needs` the first card that waits for the person's click in its Talk (`GET …/next` `open_cards`). Neither is ever a model's words. */
export type OpenCard = 'build' | 'question' | 'key' | 'pages' | 'trouble' | 'golive' | 'version';

/** The agent's state word from its `GET …/next` read, by the status strip's own rule (nextStep.ts `stateOf`), so the list and the Home
 * card say what the agent's page says (a stopped agent is "Stopped", never "Ready to go live"). null until the read arrives. */
export function homeState(next: AgentNext | undefined): StateWord | null {
  if (!next) return null;
  return stateOf({ built: next.built ? { clicked: Boolean(next.built.clicked) } : null,
    live: next.live ? { status: next.live.status, stillServing: next.live.still_serving ?? null } : null });
}

export function AgentHomeCard({ agent, onRefresh, children, copyEnabled = false, weekly = null, needs = null, state = null }: {
  agent: HomeAgent; onRefresh: () => Promise<void>; children?: ReactNode; copyEnabled?: boolean; weekly?: number | null; needs?: OpenCard | null;
  state?: StateWord | null;
}) {
  const revision = useApiAuthRevision();
  const t = useText();
  const { advanced } = useViewMode();
  // The host's placeholder "New agent" is shown in the person's language; a name the client gave is shown as written.
  const shown = shownAgentName(agent.name, t);
  const inputId = useId();
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [copying, setCopying] = useState(false);
  const builder = useAuth().builder;   // copying an agent is the owner's
  const slotFull = useLiveSlot(agent.workspace_id).full && agent.status !== 'live';   // its Go live would be refused: the plan's live agents are in use
  const inFlight = useRef(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  async function rename() {
    if (inFlight.current || !name.trim()) return;
    inFlight.current = true; setBusy(true); setError(false);
    try {
      await homeClient.rename(agent.workspace_id, { name });
      if (!alive.current || revision !== getApiAuthRevision()) return;
      await onRefresh();
      if (alive.current && revision === getApiAuthRevision()) setEditing(false);
    } catch { if (alive.current && revision === getApiAuthRevision()) setError(true); }
    finally { inFlight.current = false; if (alive.current && revision === getApiAuthRevision()) setBusy(false); }
  }
  // An amount keeps its own left-to-right order inside a right-to-left line (else "12.34 USD" reads "USD 12.34").
  const amount = (key: MessageKey, value: Cost) => {
    const [before, after] = t(key, { money: '{money}' }).split('{money}');
    return <>{before}<bdi dir="ltr">{cost(value)}</bdi>{after}</>;
  };
  // U4: a version number and a spend figure are for the owner and operator (Advanced). A client sees "Live". a built agent
  // that is not live is `ready` ("Ready to go live"); the host says `live` only from its one live fact.
  // Review F2: the live version can be an earlier one the server still serves while a newer build waits for its own Go live.
  // A host before F2 sends no `live_version`: the committed version is the live one there.
  const liveVersion = agent.live_version === undefined ? agent.version : agent.live_version;
  // stopped by its owner after its Go live: the agent page's words ("Stopped", and "Start again" for its open card)
  const stopped = state === 'stopped' && agent.status !== 'live';
  const status = stopped ? t('strip.state.stopped') : agent.status === 'live'
    ? agent.version === null ? t('home.status.unavailable')
      : advanced && liveVersion !== null ? t('home.status.liveVersion', { version: liveVersion }) : t('home.status.live')
    : t(`home.status.${agent.status}` as MessageKey);
  const dot = stopped ? 'stopped' : agent.status === 'live' && agent.version === null ? 'unavailable' : agent.status;
  const newerWaits = agent.status === 'live' && agent.version !== null && liveVersion !== null && liveVersion !== agent.version;
  return <Card aria-label={shown} className="home-agent-card" data-status={stopped ? 'stopped' : agent.status}>
    <div className="home-agent-heading">
      <span className="home-agent-initial" aria-hidden="true">{Array.from(shown)[0]?.toLocaleUpperCase()}</span>
      <h3 className="bidi-auto" dir="auto"><Link to={`/workspaces/${encodeURIComponent(agent.workspace_id)}/agent/design`}>{shown}</Link></h3>
      {agent.copied && <Badge>{t('home.copied')}</Badge>}
    </div>
    {/* slice 13: a live agent whose status could not be read gets the plain dot, never the mint "alive" one beside "not available" */}
    <p className="home-agent-status" data-status={dot}><span aria-hidden="true" className={`home-agent-dot home-agent-dot--${dot}`} />{status}</p>
    {newerWaits && <p className="ui-secondary">{t('home.status.newerReady')}</p>}
    {agent.status === 'live' && weekly !== null && <p className="home-agent-fact">{t('home.fact.weekly', { n: weekly })}</p>}
    {needs && <Link className="home-agent-needs" to={`/workspaces/${encodeURIComponent(agent.workspace_id)}/agent/design`}>
      <span aria-hidden="true" className="home-agent-dot home-agent-dot--needs_you" />{t('home.needs', { what: needs === 'golive' && slotFull ? t('dock.slotFull')
        : stopped && needs === 'golive' ? t('strip.do.startAgain') : t(`dock.${needs}` as MessageKey) })}</Link>}
    {!advanced ? null : agent.spend ? <div className="mono home-agent-spend"><p>{amount('home.spent', agent.spend.settled)}</p>
      {agent.spend.held.amount > 0 && <p>{amount('home.held', agent.spend.held)}</p>}</div> : <p className="ui-secondary">{t('home.spendUnavailable')}</p>}
    {editing ? <form className="home-agent-rename" onSubmit={event => { event.preventDefault(); void rename(); }}>
      <label htmlFor={inputId}>{t('home.nameLabel')}</label><input id={inputId} className="bidi-auto" dir="auto" value={name} disabled={busy} maxLength={128}
        onChange={event => setName(event.target.value)} autoFocus />
      {error && <p role="alert">{t('home.renameFailed')}</p>}
      <div className="ui-actions"><Button type="submit" disabled={busy || !name.trim()}>{t('home.saveName')}</Button>
        <Button disabled={busy} onClick={() => setEditing(false)}>{t('ui.cancel')}</Button></div>
    </form> : <div className="home-agent-foot">
      {agent.status === 'needs_you' && <Link className="home-agent-link" to="/inbox">{t('home.review')}</Link>}
      <Button variant="quiet" aria-label={`Rename ${agent.name}`} onClick={() => { setName(agent.name); setError(false); setEditing(true); }}>{t('home.rename')}</Button>
      {copyEnabled && !builder && agent.version !== null && <Button variant="quiet" onClick={() => setCopying(true)}>{t('home.copy')}</Button>}
    </div>}
    {copying && <CopyAgentDialog workspaceId={agent.workspace_id} name={shown} onClose={() => setCopying(false)} onDone={() => void onRefresh()} />}
    {children}
  </Card>;
}
