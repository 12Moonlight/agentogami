import { useEffect, useRef, useState, type ChangeEvent, type RefObject } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import { Check, Cpu, HardDrive, KeyRound, RefreshCw, Search, ShieldCheck } from 'lucide-react';
import { ApiFixError } from '../api/client';
import { homeClient } from '../api/homeClient';
import {
  billingModeOf, providerKeys, providersClient, shortModelName, type CatalogModel, type DefaultsView, type LockedIndex, type ProbeResult,
  type ProviderCard, type ProviderDefaults, type ProvidersView, type ReindexJob,
} from '../api/providersClient';
import { useApiAuthRevision } from '../hooks/useApiAuthRevision';
import { useAuth } from '../hooks/useAuth';
import { useBillingOn } from '../hooks/useBilling';
import { modelChoices, providerName, useModelCatalog, useProvidersView } from '../hooks/useProviders';
import { useNumber } from '../components/hostPhrases';
import { isAuthFailure, SignInNeeded } from '../components/SignInNeeded';
import { Badge, Button, Dialog, EmptyState, ErrorState, Field, IconTile, Loader, Toast } from '../components/ui/primitives';
import { Fold } from '../components/Fold';
import { useLanguage, useText, type MessageKey } from '../i18n';
import { whole } from '../components/billingFormat';
import { ProbeSteps } from '../components/ProbeSteps';
import { ProviderStatusBadge } from '../components/ProviderStatusBadge';
import './ModelsProviders.css';

type Say = (text: string) => void;

/** `/settings/models`: the workspace's model providers (managed models, the person's own API keys, local models on a self-hosted
 * install) and the four workspace defaults. Opened from the Account menu and the command palette, never from the left rail. Everything
 * shown is what the host answers; a host without these routes says so. */
export function ModelsProviders() {
  const t = useText();
  const view = useProvidersView();
  const catalog = useModelCatalog();
  const [toast, setToast] = useState('');
  const [search] = useSearchParams();
  // provider keys, the defaults, a provider test and local discovery are the owner's: a builder reads this page
  const builder = useAuth().builder;

  if (view.isPending || (catalog.isPending && catalog.fetchStatus !== 'idle')) return <div className="models-page"><Loader label={t('ui.loading')} /></div>;
  if (view.isError) {
    if (isAuthFailure(view.error)) return <div className="models-page"><SignInNeeded title={t('models.title')} signedOut={t('home.signedOut')} icon={KeyRound} withSignIn /></div>;
    return <div className="models-page"><ErrorState title={t('models.error.title')} description={t('models.error.text')}>
      <Button onClick={() => void view.refetch()}>{t('models.retry')}</Button></ErrorState></div>;
  }
  if (!view.data) return <div className="models-page"><EmptyState icon={KeyRound} title={t('models.unavailable.title')} description={t('models.unavailable.text')} /></div>;

  const data = view.data;
  const local = data.deployment_mode === 'self_hosted';
  const wanted = search.get('tab');   // a link to one part of the page (the first-run card opens `?tab=local`): scrolled to below
  // a self-hosted install with no managed models starts with the keys, as the first thing it needs
  const keysFirst = local && !data.managed_ready;
  const managed = <ManagedPanel key="managed" view={data} />;
  const keys = <KeysPanel key="keys" view={data} say={setToast} onRefreshed={() => setToast(t('models.refreshed'))} />;
  const here = <LocalPanel key="local" view={data} say={setToast} />;

  return <section className="models-page" aria-label={t('models.title')}>
    <ScrollTo target={wanted === 'keys' || (wanted === 'local' && local) ? `models-${wanted}` : ''} />
    <header className="models-head">
      <div>
        <h1>{t('models.title')}</h1>
        <p>{t('models.subtitle')}</p>
      </div>
      <ProviderStatusBadge view={data} />
    </header>
    {builder && <p className="models-assure models-assure--plain" role="note"><ShieldCheck aria-hidden="true" strokeWidth={1.75} />
      <span>{t('models.ownerOnly')}</span></p>}
    <div className="models-layout">
      <div className="models-main">
        {keysFirst ? [keys, here, managed] : [managed, keys, ...(local ? [here] : [])]}
      </div>
      {catalog.data && <aside className="models-aside"><WorkspaceDefaults view={data} models={catalog.data.models} say={setToast} /></aside>}
    </div>
    {toast && <Toast message={toast} onDismiss={() => setToast('')} />}
  </section>;
}

/** Brings one part of the page into view once, when the address names it (the page is no longer in tabs). */
function ScrollTo({ target }: { target: string }) {
  useEffect(() => {
    if (!target) return;
    const frame = requestAnimationFrame(() => document.getElementById(target)?.scrollIntoView?.({ block: 'start' }));
    return () => cancelAnimationFrame(frame);
  }, [target]);
  return null;
}

function RefreshCatalog({ onDone }: { onDone: () => void }) {
  const t = useText();
  const cache = useQueryClient();
  const revision = useApiAuthRevision();
  const [busy, setBusy] = useState(false);
  return <Button variant="quiet" disabled={busy} aria-busy={busy || undefined} onClick={async () => {
    setBusy(true);
    try { cache.setQueryData(providerKeys.catalog(revision), await providersClient.catalog(undefined, true)); onDone(); }
    catch { /* the list stays as it was */ }
    finally { setBusy(false); }
  }}><RefreshCw aria-hidden="true" strokeWidth={1.75} />{t('models.refresh')}</Button>;
}

function ManagedPanel({ view }: { view: ProvidersView }) {
  const t = useText();
  const cloud = view.deployment_mode === 'cloud';
  const [title, text]: [MessageKey, MessageKey] = view.managed_ready
    ? cloud ? ['models.managed.readyCloud', 'models.managed.readyCloud.text'] : ['models.managed.readySelf', 'models.managed.readySelf.text']
    : ['models.managed.none', 'models.managed.none.text'];
  return <section className="models-section" id="models-managed" aria-labelledby="models-managed-title">
    <div className="models-section-head">
      <div><h2 id="models-managed-title">{t('models.tab.managed')}</h2></div>
    </div>
    <article className="models-feature">
      <IconTile icon={view.managed_ready ? ShieldCheck : Cpu} tone={view.managed_ready ? 'success' : 'primary'} />
      <div>
        <h3>{t(title)}</h3>
        <p>{t(text)}</p>
        {view.managed_ready && <p className="models-uses">{(['llm', 'embedding'] as const).map(slot => <span key={slot} className="models-use">{t(`models.slot.${slot}` as MessageKey)}</span>)}</p>}
      </div>
      {view.managed_ready && <Badge mark tone="success">{t('models.card.ready')}</Badge>}
    </article>
  </section>;
}

function KeysPanel({ view, say, onRefreshed }: { view: ProvidersView; say: Say; onRefreshed: () => void }) {
  const t = useText();
  const { language } = useLanguage();
  const num = useNumber();
  const billing = useBillingOn();
  const [open, setOpen] = useState<ProviderCard | null>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const cards = view.providers.filter(card => card.needs_key);
  const owner = !useAuth().builder;
  return <section className="models-section" id="models-keys" aria-labelledby="models-keys-title">
    <div className="models-section-head">
      <div><h2 id="models-keys-title">{t('models.tab.keys')}</h2><p>{t('models.connect.note')}</p></div>
      <RefreshCatalog onDone={onRefreshed} />
    </div>
    {!view.byok_allowed ? <div className="models-notice" role="note">
      <KeyRound aria-hidden="true" strokeWidth={1.75} />
      <div><strong>{t('models.keys.notInPlan.title')}</strong><p>{t('models.keys.notInPlan.text')}</p></div>
      {billing && <Link className="ui-button ui-button--secondary" to="/pricing">{t('models.keys.viewPlans')}</Link>}
    </div> : <p className="models-assure"><ShieldCheck aria-hidden="true" strokeWidth={1.75} />
      <span>{t(view.deployment_mode === 'cloud' ? 'models.keys.cloudNote' : 'models.keys.selfNote')}</span></p>}
    {view.byok_allowed && typeof view.byok_included_runs === 'number' && <p className="models-assure models-assure--plain">
      {t('models.keys.included', { total: whole(language, view.byok_included_runs) })}</p>}
    <div className="models-grid">
      {cards.map(card => {
        const connected = card.status === 'connected';
        const timing = card.last_probe_status ? (typeof card.last_probe_ms === 'number'
          ? t('models.card.lastTestMs', { status: probeWord(t, card.last_probe_status), ms: num(card.last_probe_ms) })
          : t('models.card.lastTest', { status: probeWord(t, card.last_probe_status) })) : '';
        return <article key={card.id} className="models-provider" data-connected={connected || undefined}>
          <div className="models-provider-top">
            <IconTile icon={KeyRound} tone={connected ? 'success' : 'primary'} />
            <h3 dir="auto">{card.name}</h3>
            {card.key_unreadable
              ? <Badge mark tone="warning">{t('models.card.reenter')}</Badge>
              : <Badge mark={connected} tone={connected ? 'success' : 'neutral'}>{t(connected ? 'models.card.connected' : 'models.card.notConnected')}</Badge>}
          </div>
          <p className="models-slots"><span>{t('models.card.usedFor')}</span> {card.slots.map(slot => t(`models.slot.${slot}` as MessageKey)).join(' · ')}</p>
          {card.key_unreadable && <p className="settings-note" role="note">{t('models.card.unreadable')}</p>}
          <div className="models-provider-foot">
            <span className="models-provider-meta">
              {card.key_suffix && <span className="mono" dir="ltr">•••• {card.key_suffix}</span>}
              {card.source === 'env' && <span>{t('models.card.fromEnv')}</span>}
            </span>
            {/* secondary on every card: the page's one primary is Save defaults (managed models work without any key) */}
            {owner && view.byok_allowed && card.source !== 'env' && <Button variant="secondary"
              aria-label={`${t(connected ? 'models.card.manage' : 'models.card.connect')}: ${card.name}`}
              onClick={event => { opener.current = event.currentTarget; setOpen(card); }}>
              {t(connected ? 'models.card.manage' : 'models.card.connect')}</Button>}
          </div>
          {timing && <Fold summary={t('models.details')}><span>{timing}</span></Fold>}
        </article>;
      })}
    </div>
    <KeyDialog card={open} onClose={() => setOpen(null)} say={say} returnFocus={opener as RefObject<HTMLButtonElement>} />
  </section>;
}

/** A probe outcome in plain words ("ok" and the failure kinds the host reports). */
function probeWord(t: ReturnType<typeof useText>, outcome: string): string {
  const key = `models.probe.outcome.${outcome}` as MessageKey;
  const said = t(key);
  return said === key ? outcome : said;
}

/** The write-only key dialog: paste a key, test it against the provider (reach, key, a short live answer), and save it only when the
 * test passes. The key is held only in this dialog's state while it is open and is never shown again; the host answers with its last four. */
function KeyDialog({ card, onClose, say, returnFocus }: { card: ProviderCard | null; onClose: () => void; say: Say;
  returnFocus: RefObject<HTMLButtonElement> }) {
  const t = useText();
  const cache = useQueryClient();
  const revision = useApiAuthRevision();
  const [key, setKey] = useState('');
  const [address, setAddress] = useState('');
  const [busy, setBusy] = useState<'' | 'test' | 'save' | 'remove'>('');
  const [probe, setProbe] = useState<ProbeResult | null>(null);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  useEffect(() => { setKey(''); setProbe(null); setError(''); setConflict(false); setAddress(card?.base_url ?? ''); }, [card]);
  const refresh = () => Promise.all([cache.invalidateQueries({ queryKey: providerKeys.view(revision) }),
    cache.invalidateQueries({ queryKey: providerKeys.defaults(revision) })]);
  const baseUrl = card && !card.fixed_url && address.trim() && address.trim() !== card.base_url ? address.trim() : undefined;

  async function test(save: boolean) {
    if (!card) return;
    setBusy(save ? 'save' : 'test'); setError(''); setProbe(null);
    try {
      const result = await providersClient.test({ provider: card.id, key: key.trim() || undefined, base_url: baseUrl, live: true });
      setProbe(result);
      if (save && result.ok && key.trim()) {
        const saved = await providersClient.saveKey(card.id, key.trim(), baseUrl);
        setKey('');
        await refresh();
        say(t('models.drawer.saved', { suffix: saved.key_suffix }));
        onClose();
      }
    } catch (failure) { setError(failure instanceof Error ? failure.message : t('ui.couldNotFinishRetry')); }
    finally { setBusy(''); }
  }
  async function remove(force: boolean) {
    if (!card) return;
    setBusy('remove'); setError('');
    try {
      await providersClient.removeKey(card.id, force);
      await refresh();
      say(t('models.drawer.removed'));
      onClose();
    } catch (failure) {
      if (failure instanceof ApiFixError && failure.status === 409) setConflict(true);
      else setError(failure instanceof Error ? failure.message : t('ui.couldNotFinishRetry'));
    } finally { setBusy(''); }
  }

  const saved = card?.source === 'vault';
  return <Dialog open={card !== null} title={card ? t('models.drawer.title', { name: card.name }) : ''} onClose={onClose} returnFocus={returnFocus}>
    {card && <form className="models-dialog" onSubmit={event => { event.preventDefault(); void test(true); }}>
      <Field label={t('models.drawer.endpoint')} hint={card.fixed_url ? t('models.drawer.endpointFixed') : undefined}>
        {(id, describedBy) => <input id={id} aria-describedby={describedBy} dir="ltr" className="mono" value={address} readOnly={card.fixed_url}
          onChange={event => setAddress(event.target.value)} />}
      </Field>
      <Field label={t('models.drawer.key')} hint={t('models.drawer.keyHint')}>
        {(id, describedBy) => <input id={id} aria-describedby={describedBy} data-dialog-autofocus="" type="password" dir="ltr" autoComplete="off"
          spellCheck={false} className="mono" value={key} onChange={event => setKey(event.target.value)}
          placeholder={saved && card.key_suffix ? t('models.drawer.keyPlaceholderSaved', { suffix: card.key_suffix }) : t('models.drawer.keyPlaceholder')} />}
      </Field>
      {probe && <ProbeSteps result={probe} />}
      {error && <p role="alert" className="models-error">{error}</p>}
      {conflict && <div role="alert" className="models-notice models-notice--warning">
        <div><strong>{t('models.drawer.inUse.title')}</strong><p>{t('models.drawer.inUse.text')}</p></div>
        <Button variant="danger" disabled={busy !== ''} onClick={() => void remove(true)}>{t('models.drawer.removeForce')}</Button>
      </div>}
      <div className="ui-actions models-dialog-actions">
        {saved && !conflict && <Button variant="danger" className="models-remove" disabled={busy !== ''} aria-busy={busy === 'remove' || undefined}
          onClick={() => void remove(false)}>{t('models.drawer.remove')}</Button>}
        <Button onClick={onClose}>{t('models.drawer.close')}</Button>
        <Button disabled={busy !== '' || (!key.trim() && !saved)} aria-busy={busy === 'test' || undefined} onClick={() => void test(false)}>
          {busy === 'test' ? t('models.drawer.testing') : t('models.drawer.test')}</Button>
        <Button type="submit" variant="primary" disabled={busy !== '' || !key.trim()} aria-busy={busy === 'save' || undefined}>
          {busy === 'save' ? t('models.drawer.testing') : t('models.drawer.testSave')}</Button>
      </div>
    </form>}
  </Dialog>;
}

function LocalPanel({ view, say }: { view: ProvidersView; say: Say }) {
  const t = useText();
  const cards = view.providers.filter(card => !card.needs_key);
  return <section className="models-section" id="models-local" aria-labelledby="models-local-title">
    <div className="models-section-head">
      <div><h2 id="models-local-title">{t('models.tab.local')}</h2><p>{t('models.local.note')}</p></div>
    </div>
    <div className="models-grid models-grid--wide">
      {cards.map(card => <LocalCard key={card.id} card={card} say={say} />)}
    </div>
  </section>;
}

function LocalCard({ card, say }: { card: ProviderCard; say: Say }) {
  const t = useText();
  const num = useNumber();
  const cache = useQueryClient();
  const revision = useApiAuthRevision();
  const [address, setAddress] = useState(card.base_url);
  const [busy, setBusy] = useState<'' | 'find' | 'test'>('');
  const [found, setFound] = useState<CatalogModel[] | null>(null);
  const [probe, setProbe] = useState<ProbeResult | null>(null);
  const [error, setError] = useState('');
  const discoverable = card.id === 'ollama' || card.id === 'infinity';
  const owner = !useAuth().builder;
  async function find() {
    setBusy('find'); setError(''); setFound(null);
    try { const result = await providersClient.discover(card.id as 'ollama' | 'infinity', address.trim()); setFound(result.models); say(t('models.local.found', { n: result.count }));
      void cache.invalidateQueries({ queryKey: providerKeys.catalog(revision) }); }
    catch (failure) { setError(failure instanceof Error ? failure.message : t('ui.couldNotFinishRetry')); }
    finally { setBusy(''); }
  }
  async function test() {
    setBusy('test'); setError(''); setProbe(null);
    try { setProbe(await providersClient.test({ provider: card.id, base_url: address.trim(), live: card.slots.includes('llm') })); }
    catch (failure) { setError(failure instanceof Error ? failure.message : t('ui.couldNotFinishRetry')); }
    finally { setBusy(''); }
  }
  return <article className="models-provider models-provider--local" data-connected={card.status === 'connected' || undefined}>
    <div className="models-provider-top">
      <IconTile icon={HardDrive} tone={card.status === 'connected' ? 'success' : 'primary'} />
      <h3 dir="auto">{card.name}</h3>
      <Badge mark={card.status === 'connected'} tone={card.status === 'connected' ? 'success' : 'neutral'}>
        {t(card.status === 'connected' ? 'models.card.connected' : 'models.card.notConnected')}</Badge>
    </div>
    <p className="models-slots"><span>{t('models.card.usedFor')}</span> {card.slots.map(slot => t(`models.slot.${slot}` as MessageKey)).join(' · ')}</p>
    <Field label={t('models.local.url')} hint={card.id === 'ollama' ? t('models.local.dockerHint') : undefined}>
      {(id, describedBy) => <input id={id} aria-describedby={describedBy} dir="ltr" className="mono" value={address} onChange={event => setAddress(event.target.value)} />}
    </Field>
    {owner && <div className="models-provider-actions">
      {discoverable && <Button variant="primary" aria-label={`${t('models.local.find')}: ${card.name}`} disabled={busy !== '' || !address.trim()} aria-busy={busy === 'find' || undefined} onClick={() => void find()}>
        <Search aria-hidden="true" strokeWidth={1.75} />{t('models.local.find')}</Button>}
      <Button aria-label={`${t('models.local.test')}: ${card.name}`} disabled={busy !== '' || !address.trim()} aria-busy={busy === 'test' || undefined} onClick={() => void test()}>{t('models.local.test')}</Button>
    </div>}
    {probe && <ProbeSteps result={probe} />}
    {error && <p role="alert" className="models-error">{error}</p>}
    {found && (found.length === 0 ? <p className="ui-secondary">{t('models.local.none')}</p> : <ul className="models-found" aria-label={t('models.local.found', { n: found.length })}>
      {found.map(model => <li key={model.id}>
        <span className="mono" dir="ltr">{model.wire_model_id || model.display_name}</span>
        <span className="models-tags">
          {model.kind === 'llm' && <Badge tone={model.capabilities.tools ? 'brand' : 'warning'}>{t(model.capabilities.tools ? 'models.local.tools' : 'models.local.noTools')}</Badge>}
          {model.kind === 'llm' && model.capabilities.reasoning && <Badge>{t('models.local.thinking')}</Badge>}
          {model.kind === 'embedding' && <Badge>{model.dimensions ? t('models.local.dims', { n: num(model.dimensions) }) : t('models.slot.embedding')}</Badge>}
          {model.kind === 'rerank' && <Badge>{t('models.slot.rerank')}</Badge>}
        </span>
      </li>)}
    </ul>)}
  </article>;
}

/** The workspace defaults (brain, agent, embedding). The brain and embedding lists hold only the rows this deployment serves, and the
 * agent list those plus the person's own usable models; an empty choice keeps what runs today (the deployment's own brain and embedding
 * model, each agent's own built model). A save sends only what changed. A changed embedding model applies to new knowledge bases;
 * existing ones are listed with a re-index action. There is no reranker choice while the host has no re-ranking. */
type DefaultField = 'default_brain_model' | 'default_llm' | 'default_embedding';
function WorkspaceDefaults({ view, models, say }: { view: ProvidersView; models: CatalogModel[]; say: Say }) {
  const owner = !useAuth().builder;
  const t = useText();
  const { language } = useLanguage();
  const num = useNumber();
  const cache = useQueryClient();
  const revision = useApiAuthRevision();
  const defaults = useQuery({ queryKey: providerKeys.defaults(revision), retry: false, queryFn: ({ signal }) => providersClient.defaults(signal) });
  const server: ProviderDefaults = defaults.data?.defaults ?? view.defaults;
  const served = defaults.data?.served ?? view.served;
  const own = defaults.data?.deployment_defaults ?? view.deployment_defaults;
  const [draft, setDraft] = useState<ProviderDefaults>(server);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ text: string; field?: string } | null>(null);
  const [affected, setAffected] = useState<number | null>(null);
  const serverKey = JSON.stringify(server);
  useEffect(() => { setDraft(JSON.parse(serverKey) as ProviderDefaults); }, [serverKey]);
  const fields: DefaultField[] = ['default_brain_model', 'default_llm', 'default_embedding'];
  const changed = fields.filter(field => draft[field] !== server[field]);
  const dirty = changed.length > 0;
  const managed = t('models.mode.managed');
  const tail = (id: string) => id.slice(id.indexOf(':') + 1);
  // A served row's catalog entry (the same id, or a catalog model of that name), for its name and size
  const entryOf = (id: string) => models.find(model => model.id === id) ?? models.find(model => model.wire_model_id === tail(id) || tail(model.id) === tail(id));
  const nameOf = (id: string) => entryOf(id)?.display_name ?? shortModelName(id);
  const label = (model: CatalogModel) => `${model.display_name} · ${providerName(model.provider, view, managed)}`;
  const servedOptions = (ids: string[], current: string) => <>
    {current && !ids.includes(current) && <option value={current}>{t('models.defaults.unknownModel', { id: current })}</option>}
    {ids.map(id => <option key={id} value={id}>{nameOf(id)} · {managed}</option>)}
  </>;
  // The agent list: the served rows, then the person's own models (a connected key or a local server)
  const ownModels = modelChoices(models.filter(model => model.kind === 'llm' && billingModeOf(model.provider) !== 'managed'), view, null);
  const legacyOptions = (kind: 'llm' | 'embedding', current: string) => {
    const list = modelChoices(models.filter(model => model.kind === kind), view, current);
    return <>{current && !list.some(model => model.id === current) && <option value={current}>{t('models.defaults.unknownModel', { id: current })}</option>}
      {list.map(model => <option key={model.id} value={model.id}>{label(model)}</option>)}</>;
  };
  const brain = models.find(model => model.id === draft.default_brain_model);
  const set = (field: DefaultField) => (event: ChangeEvent<HTMLSelectElement>) => setDraft(previous => ({ ...previous, [field]: event.target.value }));
  const fieldError = (field: DefaultField) => error?.field === field && <p role="alert" className="models-error">{error.text}</p>;

  async function save() {
    setBusy(true); setError(null); setAffected(null);
    // Only what changed; the host decides how each model is paid for from that model's own provider
    const changes: Partial<ProviderDefaults> = Object.fromEntries(changed.map(field => [field, draft[field]]));
    try {
      const saved = await providersClient.saveDefaults(changes);
      cache.setQueryData<DefaultsView | null>(providerKeys.defaults(revision), previous => previous ? { ...previous, defaults: saved.defaults } : previous);
      await cache.invalidateQueries({ queryKey: providerKeys.view(revision) });
      setAffected(saved.existing_indexes_affected);
      say(t('models.defaults.saved'));
    } catch (failure) {
      setError({ text: failure instanceof Error ? failure.message : t('ui.couldNotFinishRetry'),
        field: failure instanceof ApiFixError ? failure.field : undefined });
    } finally { setBusy(false); }
  }

  const effectiveEmbedding = server.default_embedding || own?.embedding || '';
  const embedding = effectiveEmbedding ? entryOf(effectiveEmbedding) : undefined;
  const stale = effectiveEmbedding ? (defaults.data?.locked_indexes ?? []).filter(index => index.model_id !== effectiveEmbedding
    && index.model_id !== tail(effectiveEmbedding)) : [];
  const ownLabel = (id: string | undefined) => id ? t('models.defaults.deployment', { model: nameOf(id) }) : t('models.defaults.deploymentPlain');
  // The developer words of the three choices (the model's own id and how much it reads), for the "Details" fold
  const detailRows: { label: string; id: string }[] = [
    { label: t('models.defaults.brain'), id: draft.default_brain_model || own?.brain_model || '' },
    { label: t('models.defaults.agent'), id: draft.default_llm },
    { label: t('models.defaults.embedding'), id: draft.default_embedding || own?.embedding || '' },
  ].filter(row => row.id);
  return <section className="models-defaults-card" aria-labelledby="models-defaults">
    <h2 id="models-defaults">{t('models.defaults.title')}</h2>
    <p className="models-defaults-note">{t('models.defaults.note')}</p>
    <div className="models-defaults">
      <Field label={t('models.defaults.brain')} hint={t('models.defaults.brain.hint')}>
        {(id, describedBy) => <select id={id} aria-describedby={describedBy} disabled={!owner} value={draft.default_brain_model} onChange={set('default_brain_model')}>
          <option value="">{ownLabel(own?.brain_model)}</option>
          {served ? servedOptions(served.llm, draft.default_brain_model) : legacyOptions('llm', draft.default_brain_model)}</select>}
      </Field>
      {fieldError('default_brain_model')}
      <Field label={t('models.defaults.agent')} hint={t('models.defaults.agent.hint')}>
        {(id, describedBy) => <select id={id} aria-describedby={describedBy} disabled={!owner} value={draft.default_llm} onChange={set('default_llm')}>
          <option value="">{t('models.defaults.agentOwn')}</option>
          {served ? <>{servedOptions(served.llm, ownModels.some(model => model.id === draft.default_llm) ? '' : draft.default_llm)}
            {ownModels.map(model => <option key={model.id} value={model.id}>{label(model)}</option>)}</>
            : legacyOptions('llm', draft.default_llm)}</select>}
      </Field>
      {fieldError('default_llm')}
      <Field label={t('models.defaults.embedding')}
        hint={(defaults.data?.embedding_applies_to ?? 'new_indexes') === 'new_indexes' ? t('models.defaults.embedding.hint') : undefined}>
        {(id, describedBy) => <select id={id} aria-describedby={describedBy} disabled={!owner} value={draft.default_embedding} onChange={set('default_embedding')}>
          <option value="">{ownLabel(own?.embedding)}</option>
          {served ? servedOptions(served.embedding, draft.default_embedding) : legacyOptions('embedding', draft.default_embedding)}</select>}
      </Field>
      {fieldError('default_embedding')}
    </div>
    {brain && brain.kind === 'llm' && (brain.capabilities.tools
      ? brain.verified_for_brain && <p className="models-assure models-assure--plain"><Check aria-hidden="true" strokeWidth={1.75} />{t('models.defaults.brainVerified')}</p>
      : <p role="note" className="models-notice models-notice--warning models-notice--inline">{t('models.defaults.brainNoTools')}</p>)}
    {detailRows.length > 0 && <Fold summary={t('models.details.developers')}>
      <dl className="models-detail-list">
        {detailRows.map(row => { const entry = entryOf(row.id); return <div key={row.label}>
          <dt>{row.label}</dt>
          <dd><span className="mono" dir="ltr">{entry?.wire_model_id || tail(row.id)}</span>
            {typeof entry?.context_window === 'number' && <span>{t('agentModel.cap.window', { n: whole(language, entry.context_window) })}</span>}
            {typeof entry?.dimensions === 'number' && <span>{t('models.local.dims', { n: num(entry.dimensions) })}</span>}</dd>
        </div>; })}
      </dl>
    </Fold>}
    {error && !fields.includes(error.field as DefaultField) && <p role="alert" className="models-error">{error.text}</p>}
    {affected !== null && affected > 0 && <p role="status" className="models-assure models-assure--plain">{t('models.defaults.affected', { n: num(affected) })}</p>}
    {owner && <div className="models-save">
      {dirty && <Button onClick={() => setDraft(server)} disabled={busy}>{t('ui.cancel')}</Button>}
      <Button variant="primary" disabled={!dirty || busy} aria-busy={busy || undefined} onClick={() => void save()}>
        {busy ? t('models.defaults.saving') : t('models.defaults.save')}</Button>
    </div>}
    {stale.length > 0 && <Reindex indexes={stale} target={effectiveEmbedding} dimensions={embedding?.dimensions ?? null} />}
  </section>;
}

/** Knowledge bases still on an older embedding model. A re-index runs in the background and swaps the index only when it is complete;
 * the route needs one of the person's agents in its address (it checks ownership), so the first agent is used. */
function Reindex({ indexes, target, dimensions }: { indexes: LockedIndex[]; target: string; dimensions: number | null }) {
  const t = useText();
  const revision = useApiAuthRevision();
  const agents = useQuery({ queryKey: ['agent-home', revision], retry: false, queryFn: ({ signal }) => homeClient.read(signal) });
  const owner = agents.data?.agents[0]?.workspace_id;
  return <div className="models-reindex">
    <h3>{t('models.reindex.title')}</h3>
    <p className="ui-secondary">{t('models.reindex.note')}</p>
    <ul>{indexes.map(index => <ReindexRow key={index.index_name} index={index} owner={owner} target={target} dimensions={dimensions ?? index.dimensions} />)}</ul>
  </div>;
}

function ReindexRow({ index, owner, target, dimensions }: { index: LockedIndex; owner: string | undefined; target: string; dimensions: number }) {
  const t = useText();
  const num = useNumber();
  const [job, setJob] = useState<ReindexJob | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!job || !owner || job.status === 'completed' || job.status === 'failed') return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      providersClient.reindexJob(owner, job.job_id, controller.signal).then(setJob).catch(() => undefined);
    }, 2000);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [job, owner]);
  const running = job && job.status !== 'completed' && job.status !== 'failed';
  return <li>
    <span><strong dir="auto">{index.index_name}</strong> <span className="mono" dir="ltr">{index.model_id}</span></span>
    {job?.status === 'completed' ? <Badge mark tone="success">{t('models.reindex.done')}</Badge>
      : running ? <span role="status" className="ui-secondary">{t('models.reindex.running', { done: num(job.processed_chunks), total: num(job.total_chunks) })}</span>
      : owner && <Button onClick={async () => {
        setError('');
        try { setJob(await providersClient.reindex(owner, { index_name: index.index_name, target_embedding_model: target, target_dimensions: dimensions })); }
        catch (failure) { setError(failure instanceof Error ? failure.message : t('ui.couldNotFinishRetry')); }
      }}>{t('models.reindex.run')}</Button>}
    {job?.status === 'failed' && <span role="alert" className="models-error">{t('models.reindex.failed')}</span>}
    {error && <span role="alert" className="models-error">{error}</span>}
  </li>;
}

