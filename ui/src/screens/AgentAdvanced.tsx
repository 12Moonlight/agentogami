import { useCallback } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useLocation } from 'react-router-dom';
import { designerClient } from '../api/designerClient';
import { readNext } from '../api/nextClient';
import { useApiAuthRevision } from '../hooks/useApiAuthRevision';
import { KnowledgeCard } from '../components/KnowledgeCard';
import { designerFree } from '../components/StatusStrip';
import { AdvancedScope, useScopeAttributes, useText, type MessageKey } from '../i18n';
import { ADVANCED, ENGLISH_SECTIONS, type Section } from '../components/agentDestinations';
import { ActivityTab } from '../components/AdvancedActivity';
import { ChecksTab } from '../components/AdvancedChecks';
import { Blueprint, useBlueprint } from '../components/Blueprint';
import { FeedbackSettings } from '../components/FeedbackSettings';
import { OpsDocs } from '../components/ops/OpsDocs';
import { OpsTools } from '../components/ops/OpsTools';
import { OpsVault } from '../components/ops/OpsVault';
import { QualityTab } from '../components/QualityTab';
import { SpecReviewCard } from '../components/SpecReviewCard';
import { WebhooksPanel } from '../components/WebhooksPanel';
import { CopyId } from '../components/ui/CopyId';
import './AgentSettings.css';
import './AgentAdvanced.css';

/** Studio redesign slice 5: everything technical about one agent, behind the one Advanced link at the bottom of Settings, for everyone
 * (the owner's pick, 2026-11-29). The menu and every section title read in the person's language; the bodies of Files and Activity
 * stay English and left to right (05.57), the others read in the person's language. The build record holds what the review panel and the blueprint said;
 * it informs only, every decision is a card in Talk. */
export function AgentAdvanced({ workspaceId, section, onAsk }: { workspaceId: string; section: Section; onAsk: (text: string) => void }) {
  const t = useText();
  const scope = useScopeAttributes();
  const { search } = useLocation();   // the run on screen stays on screen (Activity follows the designer's `brain_run`), as the tabs keep it
  const root = `/workspaces/${encodeURIComponent(workspaceId)}/agent/advanced/`;
  const english = (key: Section) => ENGLISH_SECTIONS.includes(key);
  // every menu entry and section title reads in the person's language; only the bodies of Files and Activity stay English
  const name = (key: Section) => t(`advanced.${key}` as MessageKey);
  const body = <>
      <h2 {...(english(section) ? scope : {})}>{name(section)}</h2>
      {section === 'build' && <BuildRecord workspaceId={workspaceId} onAsk={onAsk} />}
      {section === 'tests' && <QualityTab workspaceId={workspaceId} onAsk={onAsk} />}
      {section === 'tools' && <OpsTools wsId={workspaceId} />}
      {section === 'files' && <OpsDocs wsId={workspaceId} />}
      {section === 'checks' && <ChecksTab workspaceId={workspaceId} />}
      {section === 'activity' && <ActivityTab workspaceId={workspaceId} />}
      {section === 'developers' && <p className="settings-reach-line">{t('connect.developers.moved')} <Link to={`/workspaces/${encodeURIComponent(workspaceId)}/agent/use${search}`}>{t('settings.reach.link')}</Link></p>}
      {section === 'webhooks' && <WebhooksPanel workspaceId={workspaceId} />}
      {section === 'feedback' && <FeedbackSettings workspaceId={workspaceId} />}
      {section === 'key' && <OpsVault wsId={workspaceId} />}
  </>;
  // New look: the menu says in plain words what this place is and how to leave it; the sections stay one click each.
  return <div className="agent-advanced">
    <div className="agent-advanced-side">
      <p className="agent-advanced-intro">{t('advanced.intro')}</p>
      <nav aria-label="Advanced sections" className="agent-advanced-nav">
        {ADVANCED.map(([key]) => <Link key={key} to={`${root}${key}${search}`} aria-current={key === section ? 'page' : undefined}>{name(key)}</Link>)}
      </nav>
      <Link className="agent-advanced-back" to={`/workspaces/${encodeURIComponent(workspaceId)}/agent/settings${search}`}>{t('advanced.back')}</Link>
    </div>
    {section === 'files' ? <AdvancedScope className="agent-advanced-body agent-advanced-tab">
        {body}
        {/* the documents card reads in the person's language, under the section's English files */}
        <div className="agent-advanced-documents" {...scope}><FilesDocuments workspaceId={workspaceId} /></div></AdvancedScope>
      : english(section) ? <AdvancedScope className="agent-advanced-body agent-advanced-tab">{body}</AdvancedScope> : <div className="agent-advanced-body">{body}</div>}
  </div>;
}

function BuildRecord({ workspaceId, onAsk }: { workspaceId: string; onAsk: (text: string) => void }) {
  const blueprint = useBlueprint(workspaceId, '');
  return <>
    <AdvancedScope><p><CopyId value={workspaceId} what="this agent" /></p></AdvancedScope>
    <SpecReviewCard decisions={false} rawRecord workspaceId={workspaceId} onAsk={onAsk} />
    <Blueprint data={blueprint.data} loading={blueprint.isFetching} error={blueprint.isError} refresh={() => { void blueprint.refetch(); }}
      workspaceId={workspaceId} working={false} />
  </>;
}

/**  (slice 13): the Documents card in Advanced › Files, for everyone. It is where a CSV's internal columns are chosen, a file is
 * replaced, and files the composer's tick did not add are added: the jobs the hints under Talk's composer send the person to. As in Talk,
 * the upload is the approval for each document and the card hands it to the designer with one short message (a run of its own, which the
 * conversation in Talk shows); nothing is uploaded while the designer is working. */
function FilesDocuments({ workspaceId }: { workspaceId: string }) {
  const revision = useApiAuthRevision();
  const history = useQuery({ queryKey: ['advanced-files-session', revision, workspaceId], retry: false,
    queryFn: ({ signal }) => designerClient.history(workspaceId, signal) });
  const next = useQuery({ queryKey: ['agent-next', revision, workspaceId, ''], retry: false, queryFn: ({ signal }) => readNext(workspaceId, signal) });
  const sessionId = history.data?.sessionId || `brain:${workspaceId}`;
  const handOff = useCallback(async (input: string, platformText: string = input) => {
    // Studio's own sentence is the platform's text, never the client's words; one request key per hand-off
    const admitted = await designerClient.start(sessionId, { input, platform_text: platformText, request_key: crypto.randomUUID() });
    void next.refetch();
    return admitted.run_id;
  }, [sessionId, next]);
  return <KnowledgeCard workspaceId={workspaceId} sessionId={sessionId} handOff={handOff} canHandOff={() => designerFree(next.data)} />;
}
