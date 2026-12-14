import { useState } from 'react';
import { Plug } from 'lucide-react';
import { Link, Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { homeClient } from '../api/homeClient';
import { shownAgentName } from '../hooks/agentName';
import { isAuthFailure, SignInNeeded } from '../components/SignInNeeded';
import { Button, EmptyState, ErrorState, Loader } from '../components/ui/primitives';
import { useApiAuthRevision } from '../hooks/useApiAuthRevision';
import { useText } from '../i18n';
import '../components/ConnectPanel.css';
import '../chat/bidi.css';

const usePath = (workspaceId: string) => `/workspaces/${encodeURIComponent(workspaceId)}/agent/use`;

/** The old "Connect your software" address. Everything it held is the agent page's Use your agent tab now: with one live agent, or with
 * `?agent=<id>`, this opens that tab; with several live agents and no choice, it still asks which one. */
export function ConnectPage() {
  const t = useText();
  const revision = useApiAuthRevision();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [filter, setFilter] = useState('');
  const agents = useQuery({ queryKey: ['agent-home', revision], retry: false, queryFn: ({ signal }) => homeClient.read(signal) });
  const live = (agents.data?.agents ?? []).filter(agent => agent.status === 'live');
  const only = live.length === 1 ? live[0] : undefined;
  // Named in the address: that agent's tab, without waiting for the list (a person's bookmark of /connect?agent=<id>).
  const named = params.get('agent');
  const needle = filter.trim().toLocaleLowerCase();
  const filteredLive = needle
    ? live.filter(agent => shownAgentName(agent.name, t).toLocaleLowerCase().includes(needle))
    : live;

  if (named) return <Navigate replace to={usePath(named)} />;
  if (only) return <Navigate replace to={usePath(only.workspace_id)} />;
  return <div className="connect-route"><div className="connect-page">
    <header><h1 className="title-wide">{t('connect.page.title')}</h1></header>
    {agents.isPending ? <Loader label={t('connect.loading')} />
      : agents.isError ? (isAuthFailure(agents.error)
        ? <SignInNeeded title={t('connect.error.signin')} signedOut={t('connect.page.signin')} icon={Plug} withSignIn />
        : <ErrorState title={t('connect.page.error')}><Button onClick={() => void agents.refetch()}>{t('connect.retry')}</Button></ErrorState>)
      : live.length === 0 ? <EmptyState icon={Plug} title={t('connect.page.none.title')} description={t('connect.page.none.body')}>
        <Link className="ui-button ui-button--primary" to="/">{t('connect.page.none.design')}</Link></EmptyState>
      : <>
        {live.length > 1 && <nav aria-label={t('connect.page.pick')}>
          <h2>{t('connect.page.pick')}</h2>
          <p className="ui-secondary">{t('connect.page.pickHint')}</p>
          {live.length > 6 ? (
            <div className="connect-compact-picker">
              <input
                type="search"
                dir="auto"
                aria-label={t('connect.filterPlaceholder')}
                placeholder={t('connect.filterPlaceholder')}
                value={filter}
                onChange={event => setFilter(event.target.value)}
              />
              <select
                aria-label={t('connect.page.pick')}
                value=""
                onChange={event => {
                  const id = event.target.value;
                  if (id) navigate(usePath(id));
                }}
              >
                <option value="">{t('connect.page.pick')}</option>
                {filteredLive.map(agent => (
                  <option key={agent.workspace_id} value={agent.workspace_id}>
                    {shownAgentName(agent.name, t)} ({agent.workspace_id.slice(0, 9)})
                  </option>
                ))}
              </select>
            </div>
          ) : (
            <ul className="connect-pick">{live.map(agent => <li key={agent.workspace_id}>
              <Link className="ui-button ui-button--secondary" dir="auto"
                to={usePath(agent.workspace_id)}>{shownAgentName(agent.name, t)}</Link></li>)}</ul>
          )}
        </nav>}
      </>}
  </div></div>;
}
