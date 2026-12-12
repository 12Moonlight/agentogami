import { useRef, useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { KeyWriteError, operatorKeysClient, type KeyChange, type KeyCheck, type ProbeStep, type ProviderKeyRow, type ProviderKeys } from '../api/operatorKeysClient';
import { useApiAuthRevision } from '../hooks/useApiAuthRevision';
import { useLanguage, useText, type MessageKey } from '../i18n';
import { count, utcDay, utcTime } from '../components/adminFormat';
import { Badge, Button, ConfirmDialog, Dialog, ErrorState, Field, Loader } from '../components/ui/primitives';
import './AdminKeys.css';

// The Models and keys page's provider keys (hosts/admin_keys.py): the keys this server uses, and a safe replacement of one. Paste, a
// free check against the provider, save; the key it replaces is kept to put back. A key's value is never shown: the reference, where
// the key in use comes from and its last four characters. Live agents keep the server's key file; the page says so when there are any.

const ROLE_WORDS: Record<string, MessageKey> = {
  main: 'admin.keys.role.main', summarizer: 'admin.keys.role.summarizer', embedding: 'admin.keys.role.embedding',
  client: 'admin.keys.role.client', judge: 'admin.keys.role.judge',
};
// The host's refusal codes the page words itself; any other answer shows the host's own sentence.
const REFUSALS: Record<string, MessageKey> = {
  key_refused: 'admin.keys.error.key_refused', unchecked: 'admin.keys.error.unchecked', person_required: 'admin.keys.error.person_required',
  store_off: 'admin.keys.error.store_off', last_key: 'admin.keys.error.last_key', no_previous: 'admin.keys.error.no_previous',
  mixed_address: 'admin.keys.error.mixed_address', invalid: 'admin.keys.error.invalid', missing: 'admin.keys.error.missing',
};

export function AdminKeys() {
  const revision = useApiAuthRevision();
  const t = useText();
  const keys = useQuery({ queryKey: ['admin-keys', revision], queryFn: ({ signal }) => operatorKeysClient.read(signal), retry: false,
    refetchOnWindowFocus: false });
  if (keys.isLoading) return <Loader label={t('admin.keys.loading')} />;
  if (keys.isError || !keys.data) return <ErrorState title={t('admin.keys.errorTitle')} description={t('admin.keys.errorBody')}>
    <Button onClick={() => void keys.refetch()}>{t('admin.people.retry')}</Button></ErrorState>;
  return <KeysView data={keys.data} />;
}

function useRefusal() {
  const t = useText();
  return (failure: unknown) => {
    if (failure instanceof KeyWriteError && failure.code && REFUSALS[failure.code]) return t(REFUSALS[failure.code]);
    return failure instanceof Error && failure.message ? failure.message : t('ui.couldNotFinishRetry');
  };
}

function KeysView({ data }: { data: ProviderKeys }) {
  const t = useText();
  const { language } = useLanguage();
  const queries = useQueryClient();
  const [replacing, setReplacing] = useState<ProviderKeyRow | null>(null);
  const [restoring, setRestoring] = useState<ProviderKeyRow | null>(null);
  const [removing, setRemoving] = useState<ProviderKeyRow | null>(null);
  const [notice, setNotice] = useState('');
  const refusal = useRefusal();
  const refresh = () => { void queries.invalidateQueries({ queryKey: ['admin-keys'] }); void queries.invalidateQueries({ queryKey: ['admin-system'] }); };
  // Every day and time here is UTC and says so (`adminFormat.utcDay`). "Last used" is a UTC day (YYYY-MM-DD), not a moment: read as
  // local midnight it showed the day before west of UTC (regression: a key used all morning showed yesterday).
  const day = (iso: string | null) => iso ? utcDay(language, iso) : null;
  const usedDay = day;
  const live = data.keys.find(row => row.live_agents && row.live_agents.count > 0)?.live_agents?.count ?? 0;
  const own = data.tenants_own_keys;
  return <section className="admin-keys" aria-labelledby="admin-keys-heading">
    <h2 id="admin-keys-heading">{t('admin.keys.title')}</h2>
    <p className="ui-secondary">{data.store === 'on' ? t('admin.keys.note') : t('admin.keys.storeOff', { setting: data.store_setting })}</p>
    {data.first_run && <p className="admin-keys-alert" role="status">{t('admin.keys.firstRun')}</p>}
    <div className="ui-table-wrap"><table className="ui-table admin-keys-table" aria-label={t('admin.keys.table')}>
      <thead><tr>{(['ref', 'usedBy', 'key', 'set', 'lastUsed', 'actions'] as const).map(column =>
        <th scope="col" key={column}>{t(`admin.keys.col.${column}`)}</th>)}</tr></thead>
      <tbody>{data.keys.map(row => <tr key={row.ref}>
        <th scope="row" data-label={t('admin.keys.col.ref')}><span className="admin-keys-name"><span dir="ltr" className="admin-keys-ref">{row.ref}</span>
          <span dir="ltr" className="admin-keys-providers">{row.providers.join(', ')}</span></span></th>
        <td data-label={t('admin.keys.col.usedBy')}>{row.roles.length ? row.roles.map(role => roleWords(t, language, role)).join(', ')
          : <span className="ui-secondary">{t('admin.keys.unused')}</span>}</td>
        <td data-label={t('admin.keys.col.key')}>{row.source === 'set_here'
          ? <span dir="ltr" className="admin-keys-hint" aria-label={t('admin.keys.endsWith', { hint: row.hint ?? '' })}>…{row.hint}</span>
          : row.source === 'server' ? <Badge>{t('admin.keys.source.server')}</Badge>
          // a key no role uses is not needed: no alarm for it
          : row.roles.length ? <Badge tone="danger" mark>{t('admin.keys.source.missing')}</Badge> : <Badge>{t('admin.keys.source.notSet')}</Badge>}</td>
        <td data-label={t('admin.keys.col.set')}>{row.source === 'set_here'
          ? t('admin.keys.setBy', { who: row.set_by ?? t('admin.keys.someone'), day: day(row.set_at) ?? '' })
          : <span className="ui-secondary">{row.source === 'server' ? t('admin.keys.serverSet') : '—'}</span>}</td>
        <td data-label={t('admin.keys.col.lastUsed')}>{usedDay(row.last_used_day) ?? <span aria-label={t('admin.na')}>—</span>}</td>
        <td data-label={t('admin.keys.col.actions')}><div className="admin-keys-actions">
          {row.settable && <Button variant={row.source === 'missing' ? 'primary' : 'secondary'} onClick={() => setReplacing(row)}>
            {t(row.source === 'missing' ? 'admin.keys.setKey' : 'admin.keys.replace')}</Button>}
          {row.source !== 'missing' && <TestButton row={row} />}
          {row.settable && row.previous && <Button variant="quiet" onClick={() => setRestoring(row)}>
            {t('admin.keys.putBack', { hint: row.previous.hint })}</Button>}
          {row.settable && row.source === 'set_here' && <Button variant="quiet" onClick={() => setRemoving(row)}>{t('admin.keys.remove')}</Button>}
        </div>
        {!row.settable && data.store === 'on' && !row.address && <p className="ui-secondary">{t('admin.keys.mixed')}</p>}</td>
      </tr>)}</tbody></table></div>
    {live > 0 && <p className="admin-keys-live">{t('admin.keys.liveAgents', { n: count(language, live) })}</p>}
    {own.accounts > 0 && <p className="ui-secondary">{t('admin.keys.ownKeys', { n: count(language, own.accounts),
      list: Object.entries(own.by_provider).map(([provider, n]) => `${provider} ${count(language, n)}`).join(', ') })}</p>}
    {notice && <p role="status" className="admin-keys-notice">{notice}</p>}
    {replacing && <ReplaceDialog row={replacing} onClose={() => setReplacing(null)}
      onSaved={hint => { setReplacing(null); setNotice(t('admin.keys.saved', { ref: replacing.ref, hint })); refresh(); }} />}
    <ConfirmDialog open={restoring !== null} title={t('admin.keys.putBackTitle', { ref: restoring?.ref ?? '' })}
      description={t('admin.keys.putBackBody', { hint: restoring?.previous?.hint ?? '' })} confirmLabel={t('admin.keys.putBackConfirm')}
      onClose={() => setRestoring(null)} onConfirm={async () => {
        if (!restoring) return;
        try { await operatorKeysClient.restore(restoring.ref); } catch (failure) { throw new Error(refusal(failure)); }
        setNotice(t('admin.keys.restored', { ref: restoring.ref })); refresh();
      }} />
    <ConfirmDialog open={removing !== null} title={t('admin.keys.removeTitle', { ref: removing?.ref ?? '' })}
      description={[t('admin.keys.removeBody'), firstFor(t, language, removing, 'admin.keys.firstForRemove')].filter(Boolean).join(' ')}
      confirmLabel={t('admin.keys.removeConfirm')} confirmVariant="danger"
      onClose={() => setRemoving(null)} onConfirm={async () => {
        if (!removing) return;
        try { await operatorKeysClient.remove(removing.ref); } catch (failure) { throw new Error(refusal(failure)); }
        setNotice(t('admin.keys.removed', { ref: removing.ref })); refresh();
      }} />
  </section>;
}

/** The sentence naming the roles whose own model uses `row`'s key (what a removal or a replacement changes for them), or ''. */
function firstFor(t: ReturnType<typeof useText>, language: string, row: ProviderKeyRow | null, key: MessageKey): string {
  const roles = row?.first_for ?? [];
  return roles.length ? t(key, { roles: roles.map(role => roleWords(t, language, role)).join(', ') }) : '';
}

function roleWords(t: ReturnType<typeof useText>, language: string, role: string): string {
  const [base, , position] = role.split('.');
  const word = ROLE_WORDS[base] ? t(ROLE_WORDS[base]) : base;
  return position ? t('admin.keys.role.fallback', { role: word, n: count(language, Number(position)) }) : word;
}

/** The page's list of changes (operator_audit, newest first): keys set, put back or removed, a new key that was not saved and a check of
 * a key (with the outcome, never the key), and model routes saved, used again or back to the server file's. It reads the keys page's
 * answer (the same query), and sits at the end of the page, under the models. */
export function OperatorChanges() {
  const revision = useApiAuthRevision();
  const t = useText();
  const { language } = useLanguage();
  const keys = useQuery({ queryKey: ['admin-keys', revision], queryFn: ({ signal }) => operatorKeysClient.read(signal), retry: false,
    refetchOnWindowFocus: false });
  const changes = keys.data?.changes ?? [];
  if (!changes.length) return null;
  return <section className="admin-keys-changes" aria-labelledby="admin-keys-changes"><h3 id="admin-keys-changes">{t('admin.keys.changes')}</h3>
    <ul>{changes.map(change => <li key={`${change.at}:${change.action}:${change.target}`}>
      <span className="admin-keys-when">{utcTime(language, change.at)}</span>
      {change.action === 'route_saved' || change.action === 'route_restored' || change.action === 'route_file'
        ? <span>{t(`admin.keys.action.${change.action}`, { who: change.actor, n: count(language, change.revision ?? 0) })}
          {change.note && <> “{change.note}”</>}</span>
        : change.action === 'key_refused' || change.action === 'key_tested'
          ? <span>{t(`admin.keys.action.${change.action}`, { who: change.actor })} <span dir="ltr" className="admin-keys-ref">{change.target}</span>
            {': '}{outcomeWords(t, change)}</span>
          : <span>{t(`admin.keys.action.${change.action}`, { who: change.actor })} <span dir="ltr" className="admin-keys-ref">{change.target}</span>
            {change.hint && <> <span dir="ltr" className="admin-keys-hint">…{change.hint}</span></>}</span>}
    </li>)}</ul></section>;
}

/** What a refused key change or a key check came to, in words: the check's own outcome words, never the key. */
function outcomeWords(t: ReturnType<typeof useText>, change: KeyChange): string {
  if (change.outcome === 'accepted') return t('admin.keys.change.accepted');
  if (change.outcome === 'answered') return t('admin.keys.change.answered');
  const known = `admin.keys.outcome.${change.outcome ?? ''}` as MessageKey;
  const why = change.outcome && t(known) !== known ? t(known) : t('admin.keys.change.other');
  return t(change.action === 'key_refused' ? 'admin.keys.change.notSaved' : 'admin.keys.change.failed', { why });
}

function StepsLine({ steps }: { steps: ProbeStep[] }) {
  const t = useText();
  const failed = steps.find(step => !step.ok);
  if (!failed) return null;
  const known = `admin.keys.outcome.${failed.outcome}` as MessageKey;
  return <p className="ui-secondary">{t('admin.keys.outcomeLine', { outcome: t(known) === known ? failed.outcome : t(known) })}</p>;
}

function TestButton({ row }: { row: ProviderKeyRow }) {
  const t = useText();
  const refusal = useRefusal();
  const queries = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ check?: KeyCheck; live?: boolean; error?: string } | null>(null);
  const run = async (live: boolean) => {
    setBusy(true); setResult(null);
    try { setResult({ check: await operatorKeysClient.test(row.ref, live), live }); }
    catch (failure) { setResult({ error: refusal(failure) }); }
    finally { setBusy(false); void queries.invalidateQueries({ queryKey: ['admin-keys'] }); }   // the check joins the Changes list
  };
  return <>
    <Button variant="quiet" disabled={busy} aria-busy={busy || undefined} onClick={() => void run(false)}>{t('admin.keys.test')}</Button>
    {result && <div className="admin-keys-result" role="status">
      {result.error ? <p>{result.error}</p> : result.check?.ok
        ? <p>{t(result.live ? 'admin.keys.testLiveOk' : 'admin.keys.testOk')}</p>
        : <><p>{t('admin.keys.testFailed')}</p><StepsLine steps={result.check?.steps ?? []} /></>}
      {!result.live && !result.error && <Button variant="quiet" disabled={busy} onClick={() => void run(true)}>{t('admin.keys.testLive')}</Button>}
    </div>}
  </>;
}

function ReplaceDialog({ row, onClose, onSaved }: { row: ProviderKeyRow; onClose: () => void; onSaved: (hint: string) => void }) {
  const t = useText();
  const queries = useQueryClient();
  const { language } = useLanguage();
  const refusal = useRefusal();
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [unclear, setUnclear] = useState<ProbeStep[] | null>(null);
  const inFlight = useRef(false);
  const save = async (skipCheck: boolean) => {
    if (inFlight.current || !key.trim()) return;
    inFlight.current = true; setBusy(true); setError('');
    try {
      const saved = await operatorKeysClient.replace(row.ref, key, skipCheck);
      setKey(''); onSaved(saved.hint ?? '');
    } catch (failure) {
      setUnclear(failure instanceof KeyWriteError && failure.code === 'unchecked' ? failure.steps : null);
      setError(refusal(failure));
      void queries.invalidateQueries({ queryKey: ['admin-keys'] });   // a key that was not saved joins the Changes list
    } finally { inFlight.current = false; setBusy(false); }
  };
  const submit = (event: FormEvent) => { event.preventDefault(); void save(false); };
  return <Dialog open title={t(row.source === 'missing' ? 'admin.keys.setTitle' : 'admin.keys.replaceTitle', { ref: row.ref })}
    onClose={() => { if (!inFlight.current) onClose(); }}>
    <form className="admin-keys-form" onSubmit={submit}>
      <Field label={t('admin.keys.newKey')}>{id => <input id={id} type="password" dir="ltr" autoComplete="off" spellCheck={false}
        value={key} data-dialog-autofocus onChange={event => { setKey(event.target.value); setUnclear(null); setError(''); }} />}</Field>
      <p className="ui-secondary">{t('admin.keys.sentOnlyTo')} <span dir="ltr" className="admin-keys-ref">{row.address}</span>. {t('admin.keys.checkedFree')}</p>
      {row.source !== 'missing' && firstFor(t, language, row, 'admin.keys.firstForReplace')
        && <p className="ui-secondary">{firstFor(t, language, row, 'admin.keys.firstForReplace')}</p>}
      {error && <div role="alert" className="admin-keys-error"><p>{error}</p>{unclear && <StepsLine steps={unclear} />}</div>}
      <div className="ui-actions">
        <Button disabled={busy} onClick={onClose}>{t('ui.cancel')}</Button>
        {unclear && <Button disabled={busy || !key.trim()} onClick={() => void save(true)}>{t('admin.keys.saveUnchecked')}</Button>}
        <Button type="submit" variant="primary" disabled={busy || !key.trim()} aria-busy={busy || undefined}>
          {busy ? t('ui.working') : t('admin.keys.checkAndSave')}</Button>
      </div>
    </form>
  </Dialog>;
}
