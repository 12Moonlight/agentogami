import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiFixError, subscribe } from '../api/client';
import { refreshBuildApproval } from '../api/buildCardClient';
import { notifyBlueprintChanged } from '../api/blueprintClient';
import type { BuildAudienceChoice, BuildProfileChoice } from '../api/generated';
import { useApiAuthRevision } from '../hooks/useApiAuthRevision';
import { translate, useLanguage, useText, type MessageKey } from '../i18n';
import { plainMoney } from './hostPhrases';
import { BuildChoiceGroup } from './BuildChoiceGroup';
import { friendlyModel } from './modelName';
import { Badge, Button, Card, EmptyState, ErrorState, Loader } from './ui/primitives';
import '../chat/bidi.css';

/** 05.18: records from the actual saved-proposal check, never inferred build state.
 * `readOnly` (the Advanced Checks tab): what the saved design declares, with no button and no findings (the Checks tab's
 * own Design validation card shows those). The ONLY thing it still lets a person do is the audience and profile choice, in the
 * build card's plain words: a client who chose a profile the design cannot be built with is refused before any build card exists,
 * and this is where that choice is changed. It applies to the next build card. Advanced stays English. */
const english = (key: MessageKey, vars?: Record<string, string | number>) => translate('en', key, vars);
export function CompositionReport({ workspaceId, readOnly = false, className = '' }: { workspaceId: string; readOnly?: boolean; className?: string }) {
  // The read-only form is the Advanced Checks tab: English. The form with the choice buttons speaks the person's language.
  const text = useText();
  const { language } = useLanguage();
  const say = readOnly ? english : text;
  const authRevision = useApiAuthRevision();
  const client = useQueryClient();
  const query = useQuery({
    queryKey: ['composition', authRevision, workspaceId],
    queryFn: () => api.workspaceComposition(workspaceId),
    enabled: Boolean(workspaceId), retry: false,
  });
  // Read-only mode (Advanced Checks): a saved choice also prepares a build card that is already waiting again, and the pending
  // approvals are read again, so that card never goes stale. "No card is waiting" (404) is the normal case and says nothing.
  const [refreshProblem, setRefreshProblem] = useState('');
  const afterSavedChoice = async () => {
    if (!readOnly) return;
    setRefreshProblem('');
    try { await refreshBuildApproval(workspaceId); }
    catch (reason) {
      const status = reason instanceof ApiFixError ? reason.status : 0;
      if (status !== 404) setRefreshProblem(english(status === 409 ? 'buildcard.refresh.conflict' : 'buildcard.refresh.failed'));
    } finally {
      void client.invalidateQueries({ queryKey: ['native-run-approvals'] });
      void client.invalidateQueries({ queryKey: ['native-inbox'] });
    }
  };
  const choice = useMutation({
    mutationFn: (selected: BuildProfileChoice) => api.setWorkspaceBuildProfile(workspaceId, selected),
    onSuccess: afterSavedChoice,
    onSettled: async () => {
      notifyBlueprintChanged();
      const queryKey = ['composition', authRevision, workspaceId];
      await client.cancelQueries({ queryKey });
      await client.invalidateQueries({ queryKey });
    },
  });
  const audienceChoice = useMutation({
    mutationFn: (selected: BuildAudienceChoice) => api.setWorkspaceBuildAudience(workspaceId, selected),
    onSuccess: afterSavedChoice,
    onSettled: async () => {
      notifyBlueprintChanged();
      const queryKey = ['composition', authRevision, workspaceId];
      await client.cancelQueries({ queryKey });
      await client.invalidateQueries({ queryKey });
    },
  });
  useEffect(() => {
    if (!workspaceId) return;
    return subscribe(`/api/workspaces/${encodeURIComponent(workspaceId)}/events`,
      ['file_changed', 'proposal', 'stale'], () => {
        const queryKey = ['composition', authRevision, workspaceId];
        // Invalidation alone reuses an initial GET with no data, even after an edit.
        // Retire that result before starting a check of the newly saved proposal.
        void client.cancelQueries({ queryKey }).then(() => client.invalidateQueries({ queryKey }));
      });
  }, [client, workspaceId, authRevision]);

  const data = query.data;
  const composition = data?.report.composition;
  const findings = data ? [...data.report.refusals, ...(data.report.validation?.refusals ?? [])] : [];
  return <Card aria-label="Composition check" className={className}>
    <div className="ui-actions">
      <h3>{say('agent.composition.check')}</h3>
      {!readOnly && <Button disabled={query.isFetching || !workspaceId} onClick={() => { void query.refetch(); }}>
        {say('agent.composition.run')}
      </Button>}
    </div>
    {query.isFetching ? <Loader label={say('agent.composition.checking')} />
      : query.isError ? <ErrorState title={say('agent.composition.failedTitle')} description={say('agent.composition.failedText')} />
      : !data ? <EmptyState title={say('agent.composition.empty')} />
      : <>
        {readOnly && (data.build_audience || data.build_profile) && <section className="build-card" aria-label="Choices for the next build">
          {data.build_audience && <BuildChoiceGroup kind="audience" translate={english} offered busy={audienceChoice.isPending}
            current={{ value: data.build_audience.audience, allowed: ['customer', 'internal'], revision: data.build_audience.revision, isDefault: data.build_audience.actor === null, neededByDesign: false, rule: null, needsClientChoice: false }}
            pressed={audienceChoice.isPending ? audienceChoice.variables.audience : null}
            onChoose={value => audienceChoice.mutate({ audience: value as BuildAudienceChoice['audience'], expected_revision: data.build_audience!.revision })} />}
          {audienceChoice.isError && <p role="alert">{english('buildcard.failed.audience')}</p>}
          {data.build_profile && <BuildChoiceGroup kind="profile" translate={english} offered busy={choice.isPending}
            current={{ value: data.build_profile.profile, allowed: ['assist', 'act'], revision: data.build_profile.revision, isDefault: data.build_profile.actor === null, neededByDesign: false, rule: null, needsClientChoice: false }}
            pressed={choice.isPending ? choice.variables.profile : null}
            onChoose={value => choice.mutate({ profile: value as BuildProfileChoice['profile'], expected_revision: data.build_profile!.revision })} />}
          {choice.isError && <p role="alert">{english('buildcard.failed.profile')}</p>}
          {refreshProblem && <p role="alert">{refreshProblem}</p>}
          <p className="build-help">{english('composition.appliesNext')}</p>
        </section>}
        {!readOnly && data.build_profile && <fieldset disabled={choice.isPending || query.isFetching}>
          <legend>{say('agent.composition.profileLegend')}</legend>
          <p>{say('agent.composition.selected', { name: say(data.build_profile.profile === 'act' ? 'host.profile.act' : 'host.profile.assist') })}</p>
          <p>{say('agent.composition.profileHelp')}</p>
          <div className="ui-actions">
            <Button disabled={data.build_profile.profile === 'assist'} onClick={() => choice.mutate({
              profile: 'assist', expected_revision: data.build_profile!.revision,
            })}>{say('agent.composition.chooseAssist')}</Button>
            <Button disabled={data.build_profile.profile === 'act'} onClick={() => choice.mutate({
              profile: 'act', expected_revision: data.build_profile!.revision,
            })}>{say('agent.composition.chooseAct')}</Button>
          </div>
          {choice.isError && <p role="alert">{say('agent.composition.profileFailed')}</p>}
          <p>{say('agent.composition.appliesNext')}</p>
        </fieldset>}
        {!readOnly && data.build_audience && <fieldset disabled={audienceChoice.isPending || query.isFetching}>
          <legend>{say('agent.composition.audienceLegend')}</legend>
          <p>{say('agent.composition.selected', { name: data.build_audience.audience === 'internal'
            ? say('agent.composition.audienceInternal') : say('agent.composition.audienceCustomer') })}</p>
          <p>{say('agent.composition.audienceHelp')}</p>
          <div className="ui-actions">
            <Button disabled={data.build_audience.audience === 'customer'} onClick={() => audienceChoice.mutate({
              audience: 'customer', expected_revision: data.build_audience!.revision,
            })}>{say('agent.composition.chooseCustomers')}</Button>
            <Button disabled={data.build_audience.audience === 'internal'} onClick={() => audienceChoice.mutate({
              audience: 'internal', expected_revision: data.build_audience!.revision,
            })}>{say('agent.composition.chooseInternal')}</Button>
          </div>
          {audienceChoice.isError && <p role="alert">{say('agent.composition.audienceFailed')}</p>}
          <p>{say('agent.composition.appliesNext')}</p>
        </fieldset>}
        <Badge mark tone={data.report.ok ? 'success' : 'warning'}>
          {data.report.ok ? say('agent.composition.okBadge') : say('agent.composition.needsBadge')}
        </Badge>
        <p>{say('agent.composition.against')}</p>
        {!readOnly && findings.length > 0 && <ul aria-label="Design findings">{findings.map((finding, index) =>
          <li key={`${finding.rule}:${finding.where}:${index}`} dir="auto" className="bidi-auto">{finding.message}{finding.hint && ` ${finding.hint}`}</li>)}</ul>}
        {composition && <dl>
          <dt>{say('blueprint.tile.actions')}</dt><dd dir="auto" className="bidi-auto">{composition.tools.length
            ? composition.tools.map(tool => tool.name.replace(/[_.]/g, ' ')).join(', ')
            : say('agent.composition.noTools')}</dd>
          <dt>{say('blueprint.tile.guardrails')}</dt><dd>{say('host.guardrails.summary', { profile: composition.profile, count: composition.limits.model_requests })}
            {composition.spend.per_run && ` · ${say('agent.composition.spend', { amount: plainMoney(Number(composition.spend.per_run), String(composition.spend.currency), readOnly ? undefined : language) })}`}</dd>
          <dt>{say('blueprint.tile.model')}</dt><dd dir="auto" className="bidi-auto">{Object.values(data.models ?? {}).map(role => friendlyModel(role.model)).join(', ')}</dd>
        </dl>}
        <dl>
          <dt>{say('agent.composition.indexes')}</dt><dd dir="auto" className="bidi-auto">{data.knowledge_indexes?.length ? data.knowledge_indexes.join(', ') : say('agent.composition.none')}</dd>
          <dt>{say('blueprint.tile.connections')}</dt><dd dir="auto" className="bidi-auto">{data.connectors?.length ? data.connectors.join(', ') : say('agent.composition.none')}</dd>
          <dt>{say('agent.composition.credentials')}</dt><dd dir="auto" className="bidi-auto">{data.credential_refs?.length ? data.credential_refs.join(', ') : say('agent.composition.none')}</dd>
          <dt>{say('agent.composition.skills')}</dt><dd dir="auto" className="bidi-auto">{data.skills?.length ? data.skills.map(skill => 'ref' in skill ? skill.ref : skill.path).join(', ') : say('agent.composition.none')}</dd>
        </dl>
        <p>{say('agent.composition.declarations')}</p>
      </>}
  </Card>;
}
