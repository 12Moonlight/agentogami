import { BookOpen, Cable, ExternalLink, Globe, MessageSquare, Server, SquareTerminal, type LucideIcon } from 'lucide-react';
import { useEffect, useId, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { type ConnectView } from '../api/developerKeysClient';
import { startLive, stopLive, teamChatPath, type LiveView } from '../api/goLiveClient';
import { useApiAuthRevision } from '../hooks/useApiAuthRevision';
import { useAgentLimits } from '../hooks/useAgentLimits';
import { useText, type MessageKey } from '../i18n';
import { ConnectNotReady, connectErrorKey, CopyValue, Examples, Keys, Limits, McpExamples, TestConnection, useConnectView } from './ConnectPanel';
import { PublicLinkSwitch, TeamChatAccess } from './LiveAccess';
import { StopAgentButton } from './StopAgentButton';
import { LivePanel, useLiveView } from './LivePanel';
import { useNumber } from './hostPhrases';
import { liveErrorLine } from './liveErrorLine';
import { useCurrentBuild } from './versionName';
import { Badge, Button, IconTile, Loader, Tabs } from './ui/primitives';
import './ConnectPanel.css';
import './LivePanel.css';
import './UseYourAgent.css';
import '../chat/bidi.css';

/** "Use your agent" (Studio redesign, direction C): every way to reach a built agent on one tab. Four cards say what is on and give each
 * address to copy (the chat page, the website widget, the API, MCP); under them one panel shows how to use each, and the side column keeps
 * the limits, the guides on GitHub and a note for a self-hosted install. Nothing here is new on the server: the cards read the live view
 * (`GET .../designer/live`) and the connect view (`GET .../connect`), and the switches are the ones Settings and Connect always had (the
 * public link, Stop and Start), moved here. The key's secret lives in this component's state only, as it did on the Connect page. */

export type UseTab = 'chat' | 'widget' | 'api' | 'mcp';
const USE_TABS: ReadonlyArray<UseTab> = ['chat', 'widget', 'api', 'mcp'];
const MOVING = new Set(['starting', 'waiting', 'stopping']);
export const GUIDES_BASE = 'https://github.com/agentogami/agentogami/blob/main/docs';
export const GUIDES: ReadonlyArray<{ file: string; label: MessageKey }> = [
  { file: 'USE-YOUR-AGENT.md', label: 'use.guides.use' },
  { file: 'MCP-AND-TOOLS.md', label: 'use.guides.mcp' },
  { file: 'SELF-HOSTING.md', label: 'use.guides.self' },
];

type CardState = { on: boolean; text: MessageKey };

/** Whether the chat page answers, in the card's two plain states; a start or a stop that is moving says so in the host's own word. */
function chatState(view: LiveView | undefined): CardState {
  const off: CardState = { on: false, text: 'use.state.off' };
  if (!view || !view.configured) return off;
  if (MOVING.has(view.status)) return { on: false, text: `live.status.${view.status}` as MessageKey };
  if (view.status === 'failed') return { on: false, text: 'live.status.failed' };
  const answering = view.status === 'live' || Boolean(view.refresh);   // a refresh keeps the agent answering
  if (!answering) return off;
  if (view.audience === 'internal') return view.team_chat === 'ready' ? { on: true, text: 'use.state.on' } : off;
  return view.chat_url && view.public_link !== 'off' ? { on: true, text: 'use.state.on' } : off;
}

function widgetState(view: LiveView | undefined): CardState {
  const answering = Boolean(view && (view.status === 'live' || view.refresh));
  return answering && view?.snippet && view.public_link !== 'off' ? { on: true, text: 'use.state.on' } : { on: false, text: 'use.state.off' };
}

function Card({ id, icon, title, line, state, children, onHow }: {
  id: UseTab; icon: LucideIcon; title: string; line: string; state: CardState; children: ReactNode; onHow: () => void;
}) {
  const t = useText();
  return <article className="use-card" id={`use-card-${id}`} aria-label={title} data-state={state.on ? 'on' : 'off'}>
    <header>
      <IconTile icon={icon} />
      <div><h3>{title}</h3><p>{line}</p></div>
      <Badge mark tone={state.on ? 'success' : 'neutral'}>{t(state.text)}</Badge>
    </header>
    <div className="use-card-body">{children}</div>
    <footer><Button variant="quiet" onClick={onHow}>{t('use.show')}</Button></footer>
  </article>;
}

function ChatCard({ workspaceId, view, onHow }: { workspaceId: string; view: LiveView | undefined; onHow: () => void }) {
  const t = useText();
  const revision = useApiAuthRevision();
  const cache = useQueryClient();
  const num = useNumber();
  const build = useCurrentBuild(workspaceId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // `?stop=1` (the Go live menu's "Stop <name>" when the plan's live agents are in use): the Stop confirmation is asked once on arrival
  const [params, setParams] = useSearchParams();
  const askStop = params.get('stop') === '1' && Boolean(view?.can_stop);
  async function act(call: () => Promise<LiveView>) {
    setBusy(true); setError('');
    try {
      cache.setQueryData(['golive', revision, workspaceId], await call());
      void cache.invalidateQueries({ queryKey: ['connect', revision, workspaceId] });   // the API and MCP cards follow a start or a stop at once
      void cache.invalidateQueries({ queryKey: ['agent-home'] });   // the Agents list says which agents are live (the plan's live slots)
    }
    catch (reason) {
      setError(liveErrorLine(reason, t('live.error')));
      void cache.invalidateQueries({ queryKey: ['golive', revision, workspaceId] });
    } finally { setBusy(false); }
  }
  const state = chatState(view);
  const served = Boolean(view && view.configured);
  const answering = Boolean(view && (view.status === 'live' || view.refresh));
  const team = view?.audience === 'internal';
  const address = !view || !answering ? null : team ? (view.team_chat === 'ready' ? `${window.location.origin}${teamChatPath(workspaceId)}` : null)
    : view.public_link === 'off' ? null : view.chat_url;
  return <Card id="chat" icon={MessageSquare} title={t('use.chat.title')} line={t('use.chat.line')} state={state} onHow={onHow}>
    <span id="public-link" />
    {!view ? <Loader label={t('agent.where.loading')} />
      : !served ? <p className="use-note">{t('agent.where.unavailable')}</p> : <>
        {address && <CopyValue label={t(team ? 'use.chat.teamAddress' : 'use.chat.address')} value={address} copyLabel={t('agent.where.copyLink')} />}
        {answering && team && <TeamChatAccess workspaceId={workspaceId} view={view} />}
        {answering && !team && view.chat_url && view.public_link !== 'off' && <div className="use-actions">
          <a className="ui-button ui-button--secondary" href={view.chat_url} target="_blank" rel="noopener noreferrer">
            <ExternalLink aria-hidden="true" strokeWidth={1.75} />{t('use.chat.open')}</a></div>}
        {answering && !team && view.public_link === 'off' && <p className="use-note">{t('live.public.offNote')}</p>}
        {answering && !team && <div className="use-actions"><PublicLinkSwitch workspaceId={workspaceId} view={view} compact /></div>}
        {view.status === 'not_live' && <p className="use-note">{build.number !== null ? t('agent.where.chatNotVersion', { n: num(build.number) }) : t('agent.where.chatNot')}{' '}
          <Link to={`/workspaces/${encodeURIComponent(workspaceId)}/agent/design`}>{t('agent.where.review')}</Link></p>}
        {(view.can_stop || (view.can_start && view.refresh !== 'reverted' && view.refresh !== 'mixed')) && <div className="use-actions">
          {view.can_stop && <StopAgentButton disabled={busy} onStop={() => act(() => stopLive(workspaceId))} ask={askStop}
            onAsked={() => setParams(current => { const next = new URLSearchParams(current); next.delete('stop'); return next; }, { replace: true })} />}
          {view.can_start && view.refresh !== 'reverted' && view.refresh !== 'mixed' && <Button variant="primary" disabled={busy}
            onClick={() => void act(() => startLive(workspaceId, view.allowed_origins))}>{t('live.start')}</Button>}
        </div>}
        {error && <p role="alert" dir="auto" className="connect-error bidi-auto">{error}</p>}
      </>}
  </Card>;
}

function WidgetCard({ view, onHow }: { view: LiveView | undefined; onHow: () => void }) {
  const t = useText();
  const state = widgetState(view);
  return <Card id="widget" icon={Globe} title={t('use.widget.title')} line={t('use.widget.line')} state={state} onHow={onHow}>
    {!view ? <Loader label={t('agent.where.loading')} />
      : state.on ? <CopyValue label={t('use.widget.address')} value={view.snippet!} copyLabel={t('live.copy')} code />
      : <p className="use-note">{view.configured && view.status === 'live' && view.public_link === 'off' ? t('use.widget.off')
        : view.status === 'stopped' ? t('use.widget.stopped') : t('use.widget.none')}</p>}
  </Card>;
}

const NOT_READY_TITLE = { off: 'connect.state.off.title', not_live: 'connect.state.not_live.title', restart_needed: 'connect.state.restart.title',
  internal_agent: 'connect.state.internal.title' } as const;

function ConnectCard({ id, icon, title, line, view, error, loading, address, addressLabel, onHow, offText, stopped = false }: {
  id: 'api' | 'mcp'; icon: LucideIcon; title: string; line: string; view: ConnectView | undefined; error: unknown; loading: boolean;
  address: string | null; addressLabel: string; onHow: () => void; offText?: string;
  /** the agent was live and is stopped: the card says so, as the widget card does, instead of "Not live yet" */
  stopped?: boolean;
}) {
  const t = useText();
  const on = view?.state === 'ready' && address !== null;
  return <Card id={id} icon={icon} title={title} line={line} state={{ on, text: on ? 'use.state.on' : 'use.state.off' }} onHow={onHow}>
    {loading ? <Loader label={t('connect.loading')} />
      : !view ? <p className="connect-error">{t(connectErrorKey(error, 'connect.error.load'))}</p>
      : on ? <CopyValue label={addressLabel} value={address} copyLabel={t(id === 'api' ? 'connect.copyBase' : 'connect.copyMcp')} />
      : <p className="use-note">{view.state === 'ready' ? offText : view.state === 'not_live' && stopped ? t('connect.state.stopped.line') : t(NOT_READY_TITLE[view.state])}</p>}
  </Card>;
}

function Steps({ keys }: { keys: [MessageKey, MessageKey, MessageKey] }) {
  const t = useText();
  return <ol className="use-steps" aria-label={t('use.steps.title')}>{keys.map(key => <li key={key}>{t(key)}</li>)}</ol>;
}

/** The API tab's body: the address and the model name, the examples, the keys (made and revoked here, as on the old Connect page) and the
 * connection test. Before the agent has a developer address, the host's own state is told in its own words, with its Start button. */
function ApiBody({ workspaceId, view, secret, onSecret, onChanged }: { workspaceId: string; view: ConnectView; secret: string; onSecret: (value: string) => void; onChanged: () => void }) {
  const t = useText();
  if (view.state !== 'ready') return <ConnectNotReady workspaceId={workspaceId} state={view.state} onStarted={onChanged} />;
  const agent = view.agent!;
  const baseUrl = view.base_url!;
  return <>
    <Steps keys={['use.api.step1', 'use.api.step2', 'use.api.step3']} />
    <div className="connect-facts" role="group" aria-label={t('connect.address.title')}>
      <CopyValue label={t('connect.address.baseUrl')} value={baseUrl} copyLabel={t('connect.copyBase')} />
      <CopyValue label={t('connect.address.model')} value={agent.model} copyLabel={t('connect.copyModel')} />
      <p className="connect-note">{t('connect.address.hint')}</p>
    </div>
    <Examples baseUrl={baseUrl} model={agent.model} />
    <Keys workspaceId={workspaceId} limits={view.limits!} onSecret={onSecret} />
    <TestConnection baseUrl={baseUrl} mcpUrl={view.mcp_url} secret={secret} />
  </>;
}

function McpBody({ workspaceId, view, onChanged, onOpenApi }: { workspaceId: string; view: ConnectView; onChanged: () => void; onOpenApi: () => void }) {
  const t = useText();
  if (view.state !== 'ready') return <ConnectNotReady workspaceId={workspaceId} state={view.state} onStarted={onChanged} />;
  return <>
    <Steps keys={['use.mcp.step1', 'use.mcp.step2', 'use.mcp.step3']} />
    {view.mcp_url && <CopyValue label={t('connect.address.mcpUrl')} value={view.mcp_url} copyLabel={t('connect.copyMcp')} />}
    <McpExamples mcpUrl={view.mcp_url} slug={view.agent!.slug} />
    <p className="connect-note">{t('use.mcp.useKey')} <Button variant="quiet" onClick={onOpenApi}>{t('use.mcp.openApi')}</Button></p>
  </>;
}

export function UseYourAgent({ workspaceId, onAsk }: { workspaceId: string; onAsk?: (text: string) => void }) {
  const t = useText();
  const live = useLiveView(workspaceId);
  const connect = useConnectView(workspaceId);
  const spending = useAgentLimits(workspaceId);
  // `?how=api` opens the how-to on that way (a link in a guide, or the one the Connect address used to be)
  const [params] = useSearchParams();
  const asked = params.get('how');
  const [tab, setTab] = useState<UseTab>(() => USE_TABS.find(key => key === asked) ?? 'chat');
  const [secret, setSecret] = useState('');
  const panel = useId();
  const view = connect.data;
  const refetch = () => { void connect.refetch(); };
  // a link that names one way (the header's Go live menu) brings its how-to up to the person's eyes once
  useEffect(() => {
    if (!asked || !USE_TABS.some(key => key === asked)) return;
    const frame = requestAnimationFrame(() => document.getElementById(panel)?.scrollIntoView({ block: 'start' }));
    return () => cancelAnimationFrame(frame);
  }, [asked, panel]);
  function open(next: UseTab) {
    setTab(next);
    // The panel is below the cards: bring it up to the person's eyes.
    requestAnimationFrame(() => document.getElementById(panel)?.scrollIntoView({ block: 'start', behavior: 'smooth' }));
  }
  const limits = view?.limits ?? null;
  return <div className="use-agent">
    <header className="use-head">
      <h2>{t('use.title')}</h2>
      <p>{t('use.intro')}</p>
    </header>
    <div className="use-layout">
      <div className="use-main">
        <div className="use-cards" role="group" aria-label={t('use.cards')}>
          <ChatCard workspaceId={workspaceId} view={live.data} onHow={() => open('chat')} />
          <WidgetCard view={live.data} onHow={() => open('widget')} />
          <ConnectCard id="api" icon={SquareTerminal} title={t('use.api.title')} line={t('use.api.line')} view={view} error={connect.error} loading={connect.isPending}
            address={view?.base_url ?? null} addressLabel={t('use.api.address')} onHow={() => open('api')} stopped={live.data?.status === 'stopped'} />
          <ConnectCard id="mcp" icon={Cable} title={t('use.mcp.title')} line={t('use.mcp.line')} view={view} error={connect.error} loading={connect.isPending}
            address={view?.mcp_url ?? null} addressLabel={t('use.mcp.address')} offText={t('use.mcp.none')} onHow={() => open('mcp')} stopped={live.data?.status === 'stopped'} />
        </div>
        <section className="use-how" id={panel} aria-label={t('use.howTo')}>
          <h3>{t('use.howTo')}</h3>
          <Tabs label={t('use.howToLabel')} value={tab} onChange={value => setTab(value as UseTab)} tabs={USE_TABS.map(key => ({ value: key, label: t(`use.tab.${key}` as MessageKey),
            content: key === 'chat' ? <div className="use-pane">
                <Steps keys={['use.chat.step1', 'use.chat.step2', 'use.chat.step3']} />
                <LivePanel workspaceId={workspaceId} onAsk={onAsk} part="chat" />
              </div>
              : key === 'widget' ? <div className="use-pane">
                <Steps keys={['use.widget.step1', 'use.widget.step2', 'use.widget.step3']} />
                <LivePanel workspaceId={workspaceId} onAsk={onAsk} part="widget" />
              </div>
              : <div className="use-pane">{connect.isPending ? <Loader label={t('connect.loading')} />
                : !view ? <div role="alert"><p className="connect-error">{t(connectErrorKey(connect.error, 'connect.error.load'))}</p>
                  <Button onClick={refetch}>{t('connect.retry')}</Button></div>
                : key === 'api' ? <ApiBody workspaceId={workspaceId} view={view} secret={secret} onSecret={setSecret} onChanged={refetch} />
                : <McpBody workspaceId={workspaceId} view={view} onChanged={refetch} onOpenApi={() => open('api')} />}</div> }))} />
        </section>
      </div>
      <aside className="use-side" aria-label={t('use.side.limits')}>
        <section className="use-side-block">
          {limits ? <Limits limits={limits}>
            {spending.perDay && <li>{t('use.side.perDay', { amount: spending.perDay })}</li>}
            {spending.perAnswer && <li>{t('use.side.perAnswer', { amount: spending.perAnswer })}</li>}
          </Limits> : <div className="connect-block" role="group" aria-label={t('connect.limits.title')}>
            <h4>{t('connect.limits.title')}</h4>
            {spending.perDay || spending.perAnswer ? <ul className="connect-limits">
              {spending.perDay && <li>{t('use.side.perDay', { amount: spending.perDay })}</li>}
              {spending.perAnswer && <li>{t('use.side.perAnswer', { amount: spending.perAnswer })}</li>}
            </ul> : <p className="connect-note">{t('use.side.limitsNone')}</p>}
          </div>}
        </section>
        <section className="use-side-block" aria-label={t('use.guides.title')}>
          <h4><BookOpen aria-hidden="true" strokeWidth={1.75} />{t('use.guides.title')}</h4>
          <ul className="use-guides">{GUIDES.map(guide => <li key={guide.file}>
            <a href={`${GUIDES_BASE}/${guide.file}`} target="_blank" rel="noopener noreferrer">{t(guide.label)}
              <ExternalLink aria-hidden="true" strokeWidth={1.75} /><span className="use-sr">{t('use.guides.external')}</span></a></li>)}</ul>
        </section>
        <section className="use-side-block" aria-label={t('use.self.title')}>
          <h4><Server aria-hidden="true" strokeWidth={1.75} />{t('use.self.title')}</h4>
          <p className="connect-note">{t('use.self.body')}</p>
        </section>
      </aside>
    </div>
  </div>;
}
