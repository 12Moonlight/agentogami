import { useQuery } from '@tanstack/react-query';
import { Link, useLocation } from 'react-router-dom';
import { BookOpen, Code2, Gauge, History, SlidersHorizontal } from 'lucide-react';
import { useEffect, type ReactNode } from 'react';
import { readReview } from '../api/designerFlowClient';
import { readKnowledge } from '../api/knowledgeCardsClient';
import { useApiAuthRevision } from '../hooks/useApiAuthRevision';
import { useAuth } from '../hooks/useAuth';
import { useAgentLimits } from '../hooks/useAgentLimits';
import { useText } from '../i18n';
import { useViewMode } from '../store/viewMode';
import { DownloadPanel } from '../components/DownloadPanel';
import { ImportCard } from '../components/cards/ImportCard';
import { OpsChanges } from '../components/ops/OpsChanges';
import { WorkspaceDeletion } from '../components/WorkspaceDeletion';
import { AgentModelCard, ExtraParamsEditor, useAgentModel } from '../components/AgentModel';
import { TagSettings } from '../components/TagSettings';
import { useHostText } from '../components/hostPhrases';
import { Badge, Button, IconTile } from '../components/ui/primitives';
import './AgentSettings.css';
import '../chat/bidi.css';

function Block({ icon, title, note, children }: { icon: typeof BookOpen; title: string; note: string; children: ReactNode }) {
  return <section className="settings-block" aria-label={title}>
    <header><IconTile icon={icon} /><div><h3>{title}</h3><p className="settings-note">{note}</p></div></header>
    {children}
  </section>;
}

/** Studio redesign slice 5 (plan section 1): an agent's Settings in plain words, four blocks and nothing technical: where people reach it
 * (the chat link, the website box, Stop and Start), what it knows and can reach (names only; adding or removing is asked of the designer
 * or attached in Talk), its versions, the conversation tags and running it yourself. Then Delete, and at the bottom the one Advanced link, for everyone (the
 * owner's pick, 2026-11-29): every technical surface is there. Settings decides only what it always did (Stop, Start, Go back to a version,
 * Delete, the download), each by its own card's click. */
export function AgentSettings({ workspaceId, onAsk, onDeleted }: { workspaceId: string; onAsk: (text: string) => void; onDeleted: () => void }) {
  const t = useText();
  const owner = !useAuth().builder;   // downloading and deleting the agent are the owner's (a builder's request is 403 owner_only)
  const host = useHostText();
  const view = useViewMode();
  const revision = useApiAuthRevision();
  const knowledge = useQuery({ queryKey: ['designer-knowledge', revision, workspaceId], retry: false, queryFn: ({ signal }) => readKnowledge(workspaceId, signal) });
  const review = useQuery({ queryKey: ['designer-review', revision, workspaceId], retry: false, queryFn: ({ signal }) => readReview(workspaceId, signal) });
  const limits = useAgentLimits(workspaceId);
  const sources = knowledge.data?.sources ?? [];
  const connections = (review.data?.sources ?? []).filter(item => item.kind === 'connection');
  const root = `/workspaces/${encodeURIComponent(workspaceId)}/agent/`;
  const { search, hash } = useLocation();   // the Advanced link keeps the query, as the tabs do
  // The header's model pill opens Settings at the model card (#agent-model) once that card is drawn.
  const model = useAgentModel(workspaceId);
  useEffect(() => {
    if (hash !== '#agent-model' || !model.data) return;
    const frame = requestAnimationFrame(() => document.getElementById('agent-model')?.scrollIntoView({ block: 'start' }));
    return () => cancelAnimationFrame(frame);
  }, [hash, model.data]);
  return <div className="agent-settings">
    <h2>{t('settings.title')}</h2>
    <AgentModelCard workspaceId={workspaceId} onAsk={onAsk} />
    {/* the chat page, the website widget, Stop and Start, the API and MCP moved to their own tab */}
    <p className="settings-reach-line">{t('settings.reach.moved')} <Link to={`${root}use${search}`}>{t('settings.reach.link')}</Link></p>
    <Block icon={BookOpen} title={t('settings.knows.title')} note={t('settings.knows.note')}>
      <div className="settings-pair">
        <div><h4>{t('settings.knows.sources')}</h4>
          {sources.length > 0 ? <ul className="settings-list">{sources.map(item => <li key={item.source_id} dir="auto" className="bidi-auto">{item.source}</li>)}</ul>
            : <p className="settings-note">{knowledge.isLoading ? t('settings.loading') : t('settings.knows.none')}</p>}</div>
        <div><h4>{t('settings.knows.connections')}</h4>
          {connections.length > 0 ? <ul className="settings-list">{connections.map(item => <li key={item.key}>
            <span dir="auto" className="bidi-auto">{item.service ?? host.phrase(item.key)}</span>{' '}
            <Badge mark tone={item.state === 'resolved' ? 'success' : item.state === 'pending' ? 'warning' : 'neutral'}>
              {t(item.state === 'resolved' ? 'review.source.ready' : item.state === 'pending' ? 'review.source.waiting' : item.state === 'waived' ? 'review.source.skipped' : 'review.source.withdrawn')}</Badge></li>)}</ul>
            : <p className="settings-note">{review.isLoading ? t('settings.loading') : t('settings.knows.noConnections')}</p>}</div>
      </div>
      <div className="settings-actions"><Button onClick={() => onAsk(t('settings.knows.ask'))}>{t('settings.knows.change')}</Button></div>
    </Block>
    {limits.perDay && <Block icon={Gauge} title={t('settings.limits.title')} note={t('settings.limits.note')}>
      <dl className="settings-facts">
        <div><dt>{t('buildcard.perDay')}</dt><dd><bdi dir="ltr" translate="no">{limits.perDay}</bdi></dd></div>
        {limits.perAnswer && <div><dt>{t('buildcard.perRun')}</dt><dd><bdi dir="ltr" translate="no">{limits.perAnswer}</bdi></dd></div>}
      </dl>
      <p className="settings-note">{t('buildcard.perDay.help')}</p>
    </Block>}
    <Block icon={History} title={t('settings.versions.title')} note={t('settings.versions.note')}>
      <OpsChanges wsId={workspaceId} />
    </Block>
    {/* the conversation tags the client keeps (its own card: names, meanings, the designer's suggestions) */}
    <TagSettings workspaceId={workspaceId} />
    {/* "Run it yourself": the download, and under it the import card, where the flagged answers of the client's own container come back
        as a file the person brings; the container never connects here, and the card shows only where the server offers the download */}
    {owner && <DownloadPanel workspaceId={workspaceId} />}
    <ImportCard workspaceId={workspaceId} />
    <Block icon={Code2} title={t('settings.devMode.title')} note={t('settings.devMode.note')}>
      <div className="settings-actions">
        <Button
          variant={view.advanced ? 'primary' : undefined}
          aria-pressed={view.advanced}
          onClick={() => view.setMode(view.advanced ? 'simple' : 'advanced')}
        >
          {t(view.advanced ? 'settings.devMode.enabled' : 'settings.devMode.enable')}
        </Button>
        <Link to={`${root}advanced/build${search}`} className="ui-button ui-button--quiet">
          <SlidersHorizontal aria-hidden="true" strokeWidth={1.75} />
          {t('settings.advanced')}
        </Link>
      </div>
      {view.advanced && <ExtraParamsEditor workspaceId={workspaceId} />}
    </Block>
    {owner && <section className="settings-danger" aria-label={t('settings.delete.title')}>
      <WorkspaceDeletion workspaceId={workspaceId} onDeleted={onDeleted} />
    </section>}
  </div>;
}
