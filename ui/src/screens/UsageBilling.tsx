import { useState, type ReactNode } from 'react';
import { useQueries, useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { BarChart3, ArrowUpRight } from 'lucide-react';
import { homeClient } from '../api/homeClient';
import { readNext } from '../api/nextClient';
import type { HomeDigest } from '../api/generated';
import { useApiAuthRevision } from '../hooks/useApiAuthRevision';
import { shownAgentName } from '../hooks/agentName';
import { useAuth } from '../hooks/useAuth';
import { useBillingOn, useBillingStatus } from '../hooks/useBilling';
import { homeState } from '../components/AgentHomeCard';
import { whole } from '../components/billingFormat';
import { useNumber } from '../components/hostPhrases';
import { money } from '../components/money';
import { UsageModels } from '../components/UsageModels';
import { isAuthFailure, SignInNeeded } from '../components/SignInNeeded';
import { Badge, Button, EmptyState, ErrorState, Loader, SegmentedControl, Tabs } from '../components/ui/primitives';
import { extensions } from '../extensions';
import { useShownItems } from '../extensions/types';
import { useLanguage, useText, type MessageKey } from '../i18n';
import '../chat/bidi.css';
import './UsageBilling.css';

type Period = 'this_week' | 'last_30_days';

export function UsageBilling() {
  const t = useText();
  const num = useNumber();
  const { language } = useLanguage();
  const revision = useApiAuthRevision();
  const auth = useAuth();
  const billingOn = useBillingOn();
  const billingStatus = useBillingStatus();
  const [period, setPeriod] = useState<Period>('this_week');
  const [tab, setTab] = useState('overview');
  // A build's own sub-tabs (src/extensions; none in plain Studio). With none shown the page has no tab row at all.
  const extraTabs = useShownItems(extensions.usageTabs);
  const current = extraTabs.some(extra => extra.id === tab) ? tab : 'overview';

  const home = useQuery({
    queryKey: ['agent-home', revision],
    retry: false,
    queryFn: ({ signal }) => homeClient.read(signal),
  });

  const digest = useQuery({
    queryKey: ['usage-digest', revision, period],
    enabled: home.isSuccess && (home.data?.agents.length ?? 0) > 0,
    retry: false,
    staleTime: 30_000,
    queryFn: ({ signal }) => homeClient.digest(period as HomeDigest['period'], signal),
  });

  // Each listed agent's state by the one rule the Agents list and the Home card use (its `GET …/next`): a stopped agent reads "Stopped",
  // never "Ready to go live". Cached with theirs.
  const listed = (home.data?.agents ?? []).slice(0, 50).filter(agent => agent.status !== 'unavailable');
  const next = useQueries({ queries: listed.map(agent => ({
    queryKey: ['agent-next', revision, agent.workspace_id], retry: false, staleTime: 30_000,
    queryFn: ({ signal }: { signal: AbortSignal }) => readNext(agent.workspace_id, signal),
  })) });
  const stoppedIds = new Set(listed.filter((agent, index) => agent.status !== 'live' && homeState(next[index]?.data) === 'stopped')
    .map(agent => agent.workspace_id));

  if (home.isPending || !auth.loaded) {
    return <div className="usage-page"><Loader label={t('ui.loading')} /></div>;
  }

  if (home.isError) {
    if (isAuthFailure(home.error)) {
      return <div className="usage-page">
        <SignInNeeded title={t('usage.title')} signedOut={t('home.signedOut')} icon={BarChart3} withSignIn />
      </div>;
    }
    return <div className="usage-page">
      <ErrorState title={t('home.unavailable')} description={t('home.unavailable.text')}>
        <Button onClick={() => void home.refetch()}>{t('home.reload')}</Button>
      </ErrorState>
    </div>;
  }

  const agents = home.data?.agents ?? [];
  const liveAgents = agents.filter(agent => agent.status === 'live');
  const digestAgents = digest.data?.agents ?? [];
  const measured = digestAgents.filter(item => item.state === 'measured' && item.numbers);
  const byWorkspace = new Map(digestAgents.map(item => [item.workspace_id, item]));
  const unit = digest.data?.pays_in === 'credits' ? 'credits' : 'currency';   // the cost column's one unit, named in its heading

  const totalConversations = measured.reduce((sum, item) => sum + (item.numbers?.conversations ?? 0), 0);
  const weightedSolved = measured.filter(item => typeof item.solved_percent === 'number' && (item.numbers?.conversations ?? 0) > 0);
  const solvedDenom = weightedSolved.reduce((sum, item) => sum + (item.numbers?.conversations ?? 0), 0);
  const solvedAvg = solvedDenom > 0
    ? Math.round(weightedSolved.reduce((sum, item) => sum + (item.solved_percent! * (item.numbers?.conversations ?? 0)), 0) / solvedDenom)
    : null;

  let settledMicro = 0;
  let currency = 'USD';
  let spendKnownCount = 0;
  for (const agent of agents) {
    if (agent.spend?.settled && typeof agent.spend.settled.amount === 'number') {
      settledMicro += agent.spend.settled.amount;
      currency = agent.spend.settled.currency || currency;
      spendKnownCount += 1;
    }
  }

  const account = billingStatus.data;
  const hasBillingAccount = Boolean(billingOn && account && typeof account.available === 'number');
  // An account that pays in credits sees credits all through the page: what was used in the period is the digest's credits, summed (the
  // table's own column), never the engine's dollars beside them. Dollars stay for a host that pays in currency.
  const paysInCredits = digest.data?.pays_in === 'credits' || (hasBillingAccount && account?.unit === 'credits');
  const creditsUsed = digestAgents.reduce((sum, item) => sum + (typeof item.credits === 'number' ? item.credits : 0), 0);

  const overview: ReactNode = <div className="usage-overview">
    <div className="usage-kpis">
      <article className="usage-kpi">
        <p className="usage-kpi-label">{t('usage.kpi.conversations')}</p>
        <p className="usage-kpi-value nums">{num(totalConversations)}</p>
        <p className="usage-kpi-hint">{t('usage.kpi.conversationsHint', { n: measured.length })}</p>
      </article>

      <article className="usage-kpi">
        <p className="usage-kpi-label">{t('usage.kpi.solved')}</p>
        <p className={`usage-kpi-value nums${solvedAvg !== null ? ' usage-kpi-value--ok' : ''}`}>
          {solvedAvg !== null ? `${num(solvedAvg)}%` : '—'}
        </p>
        <p className="usage-kpi-hint">{t('usage.kpi.solvedHint')}</p>
      </article>

      {paysInCredits ? <article className="usage-kpi">
        <p className="usage-kpi-label">{t('usage.kpi.creditsUsed')}</p>
        <p className="usage-kpi-value nums">{digest.data ? <>{whole(language, creditsUsed)} <small>{t('usage.kpi.creditsUnit')}</small></> : '—'}</p>
        <p className="usage-kpi-hint">{t('usage.kpi.creditsUsedHint')}</p>
      </article> : <article className="usage-kpi">
        <p className="usage-kpi-label">{t('usage.kpi.spend')}</p>
        <p className="usage-kpi-value nums"><bdi dir="ltr">{money(settledMicro, currency, language)}</bdi></p>
        <p className="usage-kpi-hint">
          {spendKnownCount > 0 ? t('usage.kpi.spendHint', { n: spendKnownCount }) : t('usage.kpi.billingOffHint')}
        </p>
      </article>}

      <article className="usage-kpi">
        {hasBillingAccount && account ? <>
          <p className="usage-kpi-label">{t('usage.kpi.credits')}</p>
          <p className="usage-kpi-value nums">{whole(language, account.available)} <small>{account.unit === 'credits' ? t('usage.kpi.creditsUnit') : account.unit}</small></p>
          {/* plans and credits are the account owner's: a builder is refused the billing page, so it is not offered here */}
          {!auth.builder && !auth.member && <Link className="usage-kpi-link" to="/settings/billing">
            <span>{t('usage.kpi.managePlan')}</span>
            <ArrowUpRight aria-hidden="true" />
          </Link>}
        </> : <>
          <p className="usage-kpi-label">{t('usage.kpi.liveFleet')}</p>
          <p className="usage-kpi-value nums">{num(liveAgents.length)}</p>
          <p className="usage-kpi-hint">{t('usage.kpi.liveFleetHint', { n: agents.length })}</p>
        </>}
      </article>
    </div>

    {/* tokens and cost by how each model is paid (managed, the person's own key, local), when the host has the usage summary */}
    <UsageModels period={period === 'last_30_days' ? '30d' : '7d'} />

    {agents.length === 0 ? (
      <EmptyState icon={BarChart3} title={t('home.empty')} description={t('usage.empty')}>
        <Link className="ui-button ui-button--primary" to="/">{t('shell.nav.home')}</Link>
      </EmptyState>
    ) : (
      <div className="usage-table-card">
        <div className="usage-table-head">
          <h2>{t('usage.table.title')}</h2>
          <p>{t('usage.table.hint')}</p>
        </div>
        <div className="usage-table-scroll">
          <table className="ui-table">
            <thead>
              <tr>
                <th>{t('usage.table.agent')}</th>
                <th>{t('usage.table.status')}</th>
                <th>{t('usage.table.chats')}</th>
                <th>{t('usage.table.solved')}</th>
                <th>{t(unit === 'credits' ? 'usage.table.credits' : 'usage.table.cost')}</th>
                <th className="usage-col-end">{t('usage.table.inspect')}</th>
              </tr>
            </thead>
            <tbody>
              {agents.slice(0, 50).map(agent => {
                const shown = shownAgentName(agent.name, t);
                const rowDigest = byWorkspace.get(agent.workspace_id);
                const chats = rowDigest?.state === 'measured' && rowDigest.numbers ? num(rowDigest.numbers.conversations) : '—';
                const solved = rowDigest?.state === 'measured' && typeof rowDigest.solved_percent === 'number'
                  ? `${num(rowDigest.solved_percent)}%`
                  : '—';
                // One unit for the whole column (the unit the host pays in): a row the digest does not measure shows a dash, never the
                // engine's dollars beside other rows' credits.
                const costText = !digest.data ? '—'
                  : unit === 'credits'
                    ? typeof rowDigest?.credits === 'number' ? t('usageModels.credits', { n: whole(language, rowDigest.credits) }) : '—'
                    : agent.spend?.settled && typeof agent.spend.settled.amount === 'number'
                      ? money(agent.spend.settled.amount, agent.spend.settled.currency || 'USD', language) : '—';
                const stopped = stoppedIds.has(agent.workspace_id);
                const tone = stopped ? 'neutral' : agent.status === 'live' ? 'success' : agent.status === 'needs_you' ? 'warning' : 'neutral';
                const statusWord = stopped ? t('strip.state.stopped') : t(`home.status.${agent.status}` as MessageKey);

                return <tr key={agent.workspace_id}>
                  <td>
                    <Link to={`/workspaces/${encodeURIComponent(agent.workspace_id)}/agent/design`} dir="auto" className="bidi-auto">
                      {shown}
                    </Link>
                  </td>
                  <td><Badge tone={tone}>{statusWord}</Badge></td>
                  <td className="nums">{chats}</td>
                  <td className="nums">{solved}</td>
                  <td className="mono"><bdi dir="ltr">{costText}</bdi></td>
                  <td className="usage-col-end">
                    <span className="usage-row-actions">
                      {agent.status === 'live' && (
                        <Link className="ui-button ui-button--quiet" to={`/workspaces/${encodeURIComponent(agent.workspace_id)}/agent/conversations`}>
                          {t('usage.table.openChats')}
                        </Link>
                      )}
                      <Link className="ui-button ui-button--quiet" to={`/workspaces/${encodeURIComponent(agent.workspace_id)}/agent/design`}>
                        {t('usage.table.openBrain')}
                      </Link>
                    </span>
                  </td>
                </tr>;
              })}
            </tbody>
          </table>
        </div>
      </div>
    )}
  </div>;

  return <section className="usage-page" aria-label={t('usage.title')}>
    <header className="usage-head">
      <div>
        <h1>{t('usage.title')}</h1>
        <p>{t('usage.subtitle')}</p>
      </div>
      {current === 'overview' && <SegmentedControl
        label={t('usage.title')}
        value={period}
        onChange={value => setPeriod(value as Period)}
        options={[
          { value: 'this_week', label: t('usage.range.week') },
          { value: 'last_30_days', label: t('usage.range.month') },
        ]}
      />}
    </header>

    {extraTabs.length
      ? <Tabs label={t('usage.tabs')} value={current} onChange={setTab} tabs={[
        { value: 'overview', label: t('usage.tab.overview'), content: overview },
        ...extraTabs.map(({ id, label, Panel }) => ({ value: id, label: t(label as MessageKey), content: <Panel /> })),
      ]} />
      : overview}
  </section>;
}
