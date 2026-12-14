import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Cpu, TriangleAlert } from 'lucide-react';
import { ApiFixError } from '../api/client';
import {
  billingModeOf, providerKeys, providersClient, shortModelName, thinkingLevelsOf, type AgentModel, type CatalogModel,
  type ThinkingLevel,
} from '../api/providersClient';
import { useApiAuthRevision } from '../hooks/useApiAuthRevision';
import { useAuth } from '../hooks/useAuth';
import { modelChoices, providerName, useModelCatalog, useProvidersView } from '../hooks/useProviders';
import { useLanguage, useText, type MessageKey } from '../i18n';
import { whole } from './billingFormat';
import { useLiveView } from './LivePanel';
import { Badge, Button, Field, SegmentedControl } from './ui/primitives';
import { Fold } from './Fold';
import './AgentModel.css';

/** The agent's model record (`null` on a host without the route). */
export function useAgentModel(workspaceId: string) {
  const revision = useApiAuthRevision();
  const auth = useAuth();
  return useQuery({ queryKey: providerKeys.agentModel(revision, workspaceId), enabled: auth.loaded && (!auth.google || auth.signedIn),
    retry: false, staleTime: 30_000, queryFn: ({ signal }) => providersClient.agentModel(workspaceId, signal) });
}

/** The catalog entry of a saved model id (matched by exact id, then by provider and wire id). */
function findModel(models: CatalogModel[] | undefined, record: Pick<AgentModel, 'model_id' | 'provider' | 'wire_model_id'>): CatalogModel | undefined {
  return models?.find(model => model.id === record.model_id)
    ?? models?.find(model => model.provider === record.provider && model.wire_model_id === record.wire_model_id);
}

/** The agent header's model and thinking pill. It opens the model card in Settings; "Untested" shows while the checks last passed on
 * another model or thinking level. A host without the route shows nothing, nor does a new agent with no build and no choice yet. */
export function AgentModelPill({ workspaceId }: { workspaceId: string }) {
  const t = useText();
  const record = useAgentModel(workspaceId);
  const catalog = useModelCatalog(Boolean(record.data));
  // before a first build and with no choice of its own the record's model is a placeholder: the header names no model the agent does not
  // run on (the build card names the model it builds with)
  if (!record.data || record.data.model_source === 'none') return null;
  const name = findModel(catalog.data?.models, record.data)?.display_name ?? shortModelName(record.data.model_id);
  const thinking = record.data.thinking_level ? t(`agentModel.thinking.${record.data.thinking_level}` as MessageKey) : '';
  const shown = thinking ? t('agentModel.pill', { model: name, thinking }) : name;
  return <Link className="agent-model-pill" to={`/workspaces/${encodeURIComponent(workspaceId)}/agent/settings#agent-model`}
    aria-label={t('agentModel.pillLabel', { model: shown })}>
    <Cpu aria-hidden="true" strokeWidth={1.75} />
    <span dir="auto" className="agent-model-pill-name">{shown}</span>
    {record.data.stale_tests && <Badge mark tone="warning">{t('agentModel.untested')}</Badge>}
  </Link>;
}

type Draft = { model_id: string; thinking: ThinkingLevel | null; temperature: string; max_output: string; num_ctx: string };
const draftOf = (record: AgentModel): Draft => ({ model_id: record.model_id, thinking: record.thinking_level,
  temperature: record.temperature === null ? '' : String(record.temperature), max_output: String(record.max_output_tokens),
  num_ctx: record.num_ctx === null ? '' : String(record.num_ctx) });

/** Settings' model card: the model, then only the controls that model's catalog capabilities offer (thinking levels, with "off" only
 * when reasoning can be turned off; temperature; a local model's context window), and the longest answer. Nothing is decided by the
 * model's name. When the checks last passed on another choice, a notice asks for them to be run again. */
export function AgentModelCard({ workspaceId, onAsk }: { workspaceId: string; onAsk: (text: string) => void }) {
  const t = useText();
  const { language } = useLanguage();
  const num = (value: number) => whole(language, value);   // token counts are large: grouped, in the language's own digits
  const cache = useQueryClient();
  const revision = useApiAuthRevision();
  const record = useAgentModel(workspaceId);
  const catalog = useModelCatalog(Boolean(record.data));
  const view = useProvidersView(Boolean(record.data));
  const live = useLiveView(workspaceId, Boolean(record.data)).data;
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [modelError, setModelError] = useState(false);   // the refusal names the model field: shown under it
  const [saved, setSaved] = useState(false);
  const [more, setMore] = useState(false);   // the Details fold; opened by itself when a field in it is not valid
  const recordKey = record.data ? JSON.stringify(record.data) : '';
  useEffect(() => { if (recordKey) setDraft(draftOf(JSON.parse(recordKey) as AgentModel)); }, [recordKey]);
  if (!record.data || !catalog.data || !view.data || !draft) return null;

  const current = record.data;
  const llms = catalog.data.llm;
  // The build's own model stays the first choice at all times, named as such (choosing it clears the agent's own choice)
  const built = current.built_model_id || null;
  const choices = modelChoices(llms, view.data, draft.model_id === built ? null : draft.model_id).filter(model => model.id !== built);
  const builtName = built ? (findModel(llms, { model_id: built, provider: built.split(':')[0], wire_model_id: '' })?.display_name ?? shortModelName(built)) : '';
  const chosen = llms.find(model => model.id === draft.model_id) ?? findModel(llms, current);
  const caps = chosen?.capabilities;
  const levels = thinkingLevelsOf(caps);
  // A level the person picked, else the saved one while the model is unchanged, else none (the provider's own default, shown selected).
  const picked = draft.thinking && levels.includes(draft.thinking) ? draft.thinking : null;
  const thinking = levels.length ? picked : null;
  const shownLevel = thinking ?? levels.find(level => level === caps?.reasoning?.default_effort) ?? levels.find(level => level === 'medium') ?? levels[0];
  const maxCap = Math.min(200_000, chosen?.max_output_tokens ?? 200_000);
  const ctxCap = Math.min(1_048_576, chosen?.context_window ?? 1_048_576);
  const temperature = caps?.temperature && draft.temperature.trim() !== '' ? Number(draft.temperature) : null;
  const maxOutput = Number(draft.max_output);
  const numCtx = caps?.num_ctx && draft.num_ctx.trim() !== '' ? Number(draft.num_ctx) : null;
  const invalid = (temperature !== null && !(temperature >= 0 && temperature <= 2)) || !(Number.isInteger(maxOutput) && maxOutput >= 128 && maxOutput <= maxCap)
    || (numCtx !== null && !(Number.isInteger(numCtx) && numCtx >= 2048 && numCtx <= ctxCap));
  const next = { model_id: draft.model_id, thinking_level: thinking, temperature, max_output_tokens: maxOutput, num_ctx: numCtx };
  const dirty = next.model_id !== current.model_id || next.thinking_level !== current.thinking_level || next.temperature !== current.temperature
    || next.max_output_tokens !== current.max_output_tokens || next.num_ctx !== current.num_ctx;
  const managed = t('models.mode.managed');
  const verified = findModel(llms, { model_id: current.verified_model_id, provider: current.verified_model_id.split(':')[0], wire_model_id: '' })?.display_name
    ?? shortModelName(current.verified_model_id);

  async function save() {
    if (!chosen && next.model_id !== current.model_id && next.model_id !== built) return;
    setBusy(true); setError(''); setModelError(false); setSaved(false);
    const provider = chosen?.provider ?? current.provider;
    try {
      const updated = built && next.model_id === built && next.model_id !== current.model_id
        ? await providersClient.clearAgentModel(workspaceId)
        : await providersClient.saveAgentModel(workspaceId, { ...next, provider, wire_model_id: chosen?.wire_model_id ?? current.wire_model_id,
          billing_mode: billingModeOf(provider), extra_params: current.extra_params });
      cache.setQueryData(providerKeys.agentModel(revision, workspaceId), updated);
      void cache.invalidateQueries({ queryKey: ['golive', revision, workspaceId] });   // the live agent's "next Refresh" line
      setSaved(true);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t('ui.couldNotFinishRetry'));
      setModelError(failure instanceof ApiFixError && failure.field === 'model_id');
    } finally { setBusy(false); }
  }

  return <section id="agent-model" className="settings-block agent-model" aria-labelledby="agent-model-title">
    <header>
      <h3 id="agent-model-title">{t('agentModel.title')}</h3><p className="settings-note">{t('agentModel.note')}</p>
    </header>
    {live?.status === 'live' && live.model_change_pending && <p role="note" className="settings-note">{t('agentModel.liveRefresh')}</p>}
    {current.stale_tests && <div role="note" className="agent-model-stale">
      <TriangleAlert aria-hidden="true" strokeWidth={1.75} />
      <div><strong>{t('agentModel.stale.title')}</strong><p>{t('agentModel.stale.text', { model: verified })}</p></div>
      <Button onClick={() => onAsk(t('agentModel.stale.ask'))}>{t('agentModel.stale.rerun')}</Button>
    </div>}
    <div className="agent-model-grid">
      <Field label={t('agentModel.model')} className="agent-model-wide">
        {id => <select id={id} value={draft.model_id} onChange={event => { setSaved(false); setDraft({ ...draft, model_id: event.target.value }); }}>
          {built && <option value={built}>{t('agentModel.builtOption', { model: builtName })}</option>}
          {draft.model_id !== built && !llms.some(model => model.id === draft.model_id) && <option value={draft.model_id}>{shortModelName(draft.model_id)}</option>}
          {choices.map(model => <option key={model.id} value={model.id}>{model.display_name} · {providerName(model.provider, view.data, managed)}</option>)}
        </select>}
      </Field>
      {modelError && error && <p role="alert" className="agent-model-error agent-model-wide">{error}</p>}
      {levels.length > 0 && <div className="ui-field agent-model-wide" role="group" aria-labelledby="agent-model-thinking">
        <span id="agent-model-thinking" className="agent-model-label">{t('agentModel.thinking')}</span>
        <SegmentedControl value={shownLevel} onChange={value => { setSaved(false); setDraft({ ...draft, thinking: value }); }}
          options={levels.map(level => ({ value: level, label: t(`agentModel.thinking.${level}` as MessageKey) }))} />
      </div>}
    </div>
    {/* the developer words: what the model can do, how long an answer may be, the temperature and a local model's window */}
    <Fold summary={t('models.details')} open={more || invalid} onToggle={setMore} className="agent-model-details">
      {caps && <p className="agent-model-caps">
        {caps.tools && <Badge>{t('agentModel.cap.tools')}</Badge>}
        {caps.vision && <Badge>{t('agentModel.cap.vision')}</Badge>}
        {caps.prompt_caching && <Badge>{t('agentModel.cap.cache')}</Badge>}
        {typeof chosen?.context_window === 'number' && <Badge>{t('agentModel.cap.window', { n: num(chosen.context_window) })}</Badge>}
      </p>}
      <div className="agent-model-grid">
        {caps?.temperature && <Field label={t('agentModel.temperature')} hint={t('agentModel.temperature.hint')}>
          {(id, describedBy) => <input id={id} aria-describedby={describedBy} type="number" inputMode="decimal" min={0} max={2} step={0.1} dir="ltr"
            value={draft.temperature} onChange={event => { setSaved(false); setDraft({ ...draft, temperature: event.target.value }); }} />}
        </Field>}
        <Field label={t('agentModel.maxOutput')} hint={t('agentModel.maxOutput.hint', { n: num(maxCap) })}>
          {(id, describedBy) => <input id={id} aria-describedby={describedBy} type="number" inputMode="numeric" min={128} max={maxCap} step={1} dir="ltr"
            value={draft.max_output} onChange={event => { setSaved(false); setDraft({ ...draft, max_output: event.target.value }); }} />}
        </Field>
        {caps?.num_ctx && <Field label={t('agentModel.numCtx')} hint={t('agentModel.numCtx.hint')}>
          {(id, describedBy) => <input id={id} aria-describedby={describedBy} type="number" inputMode="numeric" min={2048} max={ctxCap} step={1024} dir="ltr"
            value={draft.num_ctx} onChange={event => { setSaved(false); setDraft({ ...draft, num_ctx: event.target.value }); }} />}
        </Field>}
      </div>
    </Fold>
    {error && !modelError && <p role="alert" className="agent-model-error">{error}</p>}
    <div className="settings-actions agent-model-actions">
      <Link className="ui-button ui-button--quiet" to="/settings/models">{t('agentModel.workspaceDefaults')}</Link>
      {saved && !dirty && <span role="status" className="agent-model-saved">{t('agentModel.saved')}</span>}
      <Button variant="primary" disabled={!dirty || invalid || busy} aria-busy={busy || undefined} onClick={() => void save()}>
        {busy ? t('agentModel.saving') : t('agentModel.save')}</Button>
    </div>
  </section>;
}

/** Developer Inspector only: extra provider settings as a JSON object, saved with the rest of the agent's model record. The host
 * refuses settings that would get around safety, budgets or keys, and its refusal is shown as it says it. */
export function ExtraParamsEditor({ workspaceId }: { workspaceId: string }) {
  const t = useText();
  const cache = useQueryClient();
  const revision = useApiAuthRevision();
  const record = useAgentModel(workspaceId);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const serverText = record.data ? JSON.stringify(record.data.extra_params ?? {}, null, 2) : '';
  useEffect(() => { setText(serverText); }, [serverText]);
  if (!record.data) return null;
  const current = record.data;
  let parsed: Record<string, unknown> | null = null;
  try { const value: unknown = JSON.parse(text || '{}'); if (value && typeof value === 'object' && !Array.isArray(value)) parsed = value as Record<string, unknown>; }
  catch { parsed = null; }
  return <div className="agent-model-extra">
    <Field label={t('agentModel.extra.title')} hint={t('agentModel.extra.hint')}>
      {(id, describedBy) => <textarea id={id} aria-describedby={describedBy} dir="ltr" spellCheck={false} rows={5} className="mono"
        aria-invalid={parsed === null || undefined} value={text} onChange={event => { setSaved(false); setText(event.target.value); }} />}
    </Field>
    {parsed === null && <p role="alert" className="agent-model-error">{t('agentModel.extra.invalid')}</p>}
    {error && <p role="alert" className="agent-model-error">{error}</p>}
    <div className="settings-actions">
      {saved && <span role="status" className="agent-model-saved">{t('agentModel.extra.saved')}</span>}
      <Button disabled={parsed === null || busy || text === serverText} aria-busy={busy || undefined} onClick={async () => {
        if (!parsed) return;
        setBusy(true); setError(''); setSaved(false);
        try {
          const updated = await providersClient.saveAgentModel(workspaceId, { model_id: current.model_id, wire_model_id: current.wire_model_id,
            provider: current.provider, billing_mode: current.billing_mode, thinking_level: current.thinking_level, temperature: current.temperature,
            max_output_tokens: current.max_output_tokens, num_ctx: current.num_ctx, extra_params: parsed });
          cache.setQueryData(providerKeys.agentModel(revision, workspaceId), updated);
          setSaved(true);
        } catch (failure) { setError(failure instanceof Error ? failure.message : t('ui.couldNotFinishRetry')); }
        finally { setBusy(false); }
      }}>{t('agentModel.extra.save')}</Button>
    </div>
  </div>;
}
