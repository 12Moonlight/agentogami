import { useEffect, useRef, useState } from 'react';
import { CircleAlert, CircleCheck, Plus, X } from 'lucide-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiFixError } from '../api/client';
import { budgetCapsClient, type BudgetCaps } from '../api/operatorClient';
import { useApiAuthRevision } from '../hooks/useApiAuthRevision';
import { parseCount, parseDollars, showDollars, toDollarsText } from '../components/capsMoney';
import { money } from '../components/adminFormat';
import { utcTime } from '../components/adminFormat';
import { Button, Dialog, ErrorState, Field, Loader } from '../components/ui/primitives';
import './SpendingLimits.css';

// the money limits are set here by an operator; the files only give the starting values. Amounts go to the host as whole
// micro-units, converted by string parsing (components/capsMoney.ts). A limit the host reports as null is not used in this deployment:
// it is shown that way, cannot be edited and is sent back as null. the brain's per-run limit and the background-task limit are
// saved in the same save; each has a default from the deployment's settings and "Use default" sends null for it.
const ONLY_PLATFORM = 'Only the platform’s own operator can see and change the spending limits.';
const MAX_ACCOUNT_CHARS = 128;   // the paid plan file's own rule (agentogami/kernel/budget/caps.py MAX_ACCOUNT_CHARS)
type LimitKey = 'platform_day' | 'trial_day' | 'paid_day';
const limits: { key: LimitKey; label: string; help: string }[] = [
  { key: 'platform_day', label: 'Platform daily limit (all clients together)', help: 'The most the platform spends in one day across every client. New work waits once it is reached.' },
  { key: 'trial_day', label: 'Trial plan: daily limit per client', help: 'The most one client on the trial plan can spend in one day.' },
  { key: 'paid_day', label: 'Paid plan: daily limit per client', help: 'The most one client on the paid plan can spend in one day.' },
];

export function SpendingLimits() {
  const revision = useApiAuthRevision();
  const client = useQueryClient();
  const [reloads, setReloads] = useState(0);
  const [saved, setSaved] = useState('');
  const caps = useQuery({ queryKey: ['budget-caps', revision], queryFn: ({ signal }) => budgetCapsClient.read(signal), retry: false,
    refetchOnWindowFocus: false });
  if (caps.isLoading) return <Loader label="Getting the spending limits" />;
  if (caps.isError || !caps.data) {
    // An operator of another account can open this area but is told 404 here: those limits are the platform's own.
    const status = caps.error instanceof ApiFixError ? caps.error.status : 0;
    const denied = [401, 403, 404].includes(status);
    return <ErrorState title={denied ? 'Platform operators only' : 'Spending limits are unavailable'}
      description={status === 401 ? 'Sign in to see the spending limits.' : denied ? ONLY_PLATFORM : 'The spending limits could not be loaded. Try again.'}>
      {!denied && <Button onClick={() => void caps.refetch()}>Try again</Button>}</ErrorState>;
  }
  // The form restarts from the host's values whenever a save or a reload brings new ones.
  return <CapsForm key={`${caps.data.revision}:${reloads}`} data={caps.data} saved={saved}
    onSaved={(next, message) => { client.setQueryData(['budget-caps', revision], next); setSaved(message); }}
    onReload={async () => { setSaved(''); await caps.refetch(); setReloads(count => count + 1); }} />;
}

function whenText(iso: string | null): string {
  const date = iso ? new Date(iso) : null;
  if (!date || Number.isNaN(date.getTime())) return 'an unknown date';
  return utcTime('en', date.toISOString());   // the Operator area's one format
}

function CapsForm({ data, saved, onSaved, onReload }: {
  data: BudgetCaps; saved: string; onSaved: (next: BudgetCaps, message: string) => void; onReload: () => Promise<void>;
}) {
  const [text, setText] = useState<Record<LimitKey, string>>({
    platform_day: data.platform_day === null ? '' : toDollarsText(data.platform_day),
    trial_day: data.trial_day === null ? '' : toDollarsText(data.trial_day),
    paid_day: data.paid_day === null ? '' : toDollarsText(data.paid_day),
  });
  // while `useDefault` is on the field shows the settings' value and a save sends null for it.
  const [run, setRun] = useState({ text: data.per_run === null ? '' : toDollarsText(data.per_run), useDefault: !data.per_run_saved });
  const [tasks, setTasks] = useState({ text: data.task_runs_max === null ? '' : String(data.task_runs_max), useDefault: !data.task_runs_max_saved });
  const [accounts, setAccounts] = useState<string[]>(data.paid_accounts);
  const [newAccount, setNewAccount] = useState('');
  const [accountError, setAccountError] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ kind: 'conflict' | 'refused' | 'denied'; message: string } | null>(null);
  const [message, setMessage] = useState(saved);
  // A save remounts the form from the saved values; focus goes to the success notice so a keyboard or screen reader user hears it.
  const notice = useRef<HTMLParagraphElement>(null);
  useEffect(() => { if (saved) notice.current?.focus(); }, [saved]);

  // What would be sent: a limit the host does not use stays null; a used one is parsed from its text.
  const parsed = Object.fromEntries(limits.map(({ key }) => [key, data[key] === null ? { micro: null } : parseDollars(text[key])])) as
    Record<LimitKey, { micro: number | null } | { error: string }>;
  const problems = limits.filter(({ key }) => 'error' in parsed[key]);
  const changed = limits.filter(({ key }) => {
    const value = parsed[key];
    return !('error' in value) && value.micro !== data[key];
  });
  const accountsChanged = accounts.length !== data.paid_accounts.length || accounts.some((name, index) => name !== data.paid_accounts[index]);

  // what would be sent for the two run limits (null = the settings' value), and what is wrong with it. The host checks the same
  // bounds again; these only save a round trip.
  const platformNow = 'error' in parsed.platform_day ? data.platform_day : parsed.platform_day.micro;
  const runParsed = data.per_run_file === null || run.useDefault ? null : parseDollars(run.text);
  let runError = runParsed && 'error' in runParsed ? runParsed.error : undefined;
  const runMicro = runParsed && 'micro' in runParsed ? runParsed.micro : null;
  if (!runError && runMicro !== null) {
    if (data.per_run_min !== null && runMicro < data.per_run_min) runError = `The limit must be at least ${showDollars(data.per_run_min)}, so the assistant’s short chat answers can always start.`;
    else if (platformNow !== null && runMicro > platformNow) runError = `The limit cannot be above the platform daily limit (${showDollars(platformNow)}).`;
  }
  const tasksParsed = data.task_runs_max_file === null || tasks.useDefault ? null : parseCount(tasks.text, data.task_runs_max_upper);
  const tasksError = tasksParsed && 'error' in tasksParsed ? tasksParsed.error : undefined;
  const tasksCount = tasksParsed && 'count' in tasksParsed ? tasksParsed.count : null;
  const runWas = data.per_run_saved ? data.per_run : null;
  const tasksWas = data.task_runs_max_saved ? data.task_runs_max : null;
  // A value typed equal to the one in force is not a change: it must not pin the settings' value as a saved override ("Use default" is
  // the only way back to following the settings, and a value that differs is the only way to save one).
  const runSent = runError ? undefined : runMicro === data.per_run ? runWas : runMicro;
  const tasksSent = tasksError ? undefined : tasksCount === data.task_runs_max ? tasksWas : tasksCount;
  const runChanged = runSent !== undefined && runSent !== runWas;
  const tasksChanged = tasksSent !== undefined && tasksSent !== tasksWas;
  const runProblems = (runError ? 1 : 0) + (tasksError ? 1 : 0);

  const dirty = changed.length > 0 || accountsChanged || problems.length > 0 || runChanged || tasksChanged || runProblems > 0;
  const canSave = dirty && problems.length === 0 && runProblems === 0 && !busy;

  function addAccount() {
    const name = newAccount.trim();
    if (!name) { setAccountError('Type the client’s account name first.'); return; }
    if (name === '*') { setAccountError('That name is not a client. Type one client’s account name.'); return; }
    if (name.length > MAX_ACCOUNT_CHARS) { setAccountError(`Account names are at most ${MAX_ACCOUNT_CHARS} characters.`); return; }
    if (accounts.includes(name)) { setAccountError(`${name} is already on the paid plan.`); return; }
    setAccounts([...accounts, name]); setNewAccount(''); setAccountError(''); setMessage('');
  }

  async function save() {
    setBusy(true); setFailure(null);
    const body = {
      platform_day: (parsed.platform_day as { micro: number | null }).micro,
      trial_day: (parsed.trial_day as { micro: number | null }).micro,
      paid_day: (parsed.paid_day as { micro: number | null }).micro,
      per_run: runSent ?? null, task_runs_max: tasksSent ?? null,
      paid_accounts: accounts, revision: data.revision,
    };
    try {
      const next = await budgetCapsClient.save(body);
      setConfirming(false);
      onSaved(next, 'Spending limits saved. They apply to new work at once.');
    } catch (reason) {
      setConfirming(false);
      if (reason instanceof ApiFixError && reason.status === 409) setFailure({ kind: 'conflict', message: 'Someone else changed the spending limits while you were editing.' });
      else if (reason instanceof ApiFixError && reason.status === 422 && reason.message.startsWith('per_run')) setFailure({ kind: 'refused', message: `The host did not accept the per-run limit. It must be at least ${data.per_run_min === null ? '$0.000001' : showDollars(data.per_run_min)} and no more than the platform daily limit.` });
      else if (reason instanceof ApiFixError && reason.status === 422 && reason.message.startsWith('task_runs_max')) setFailure({ kind: 'refused', message: `The host did not accept the background-task limit. It must be a whole number${data.task_runs_max_upper === null ? '' : ` from 1 to ${data.task_runs_max_upper}`}.` });
      else if (reason instanceof ApiFixError && reason.status === 422) setFailure({ kind: 'refused', message: 'The host did not accept these limits. Check that every amount is above zero and every client name is valid, then save again.' });
      else if (reason instanceof ApiFixError && reason.status === 401) setFailure({ kind: 'denied', message: 'Sign in again to change the spending limits.' });
      else if (reason instanceof ApiFixError && [403, 404].includes(reason.status)) setFailure({ kind: 'denied', message: ONLY_PLATFORM });
      else setFailure({ kind: 'refused', message: 'The limits could not be saved. Your edits are kept; try again.' });
    } finally { setBusy(false); }
  }

  const platform = data.platform_day;
  const spent = data.today.platform_spent;
  const held = data.today.platform_held;
  const removed = data.paid_accounts.filter(name => !accounts.includes(name));
  const added = accounts.filter(name => !data.paid_accounts.includes(name));

  return <form className="caps-form" aria-label="Spending limits" noValidate onSubmit={event => { event.preventDefault(); if (canSave) setConfirming(true); }}>
    <p className="caps-source">{data.source === 'admin'
      ? `Last changed by an operator on ${whenText(data.updated_at)}.`
      : 'Starting values from the deployment files. Nothing has been changed here yet.'}</p>
    <section className="caps-today" aria-label="Today’s spending">
      <h2>Today</h2>
      <p><strong className="caps-figure">{money('en', spent, 'USD')}</strong> spent{platform !== null ? <> of the <strong className="caps-figure">{showDollars(platform)}</strong> platform limit</> : ' (no platform limit is used in this deployment)'}
        {held > 0 && <>, with <span className="caps-figure">{money('en', held, 'USD')}</span> set aside for work in progress</>}.</p>
      <p className="ui-secondary">Day: {data.today.period}</p>
    </section>

    {message && <p ref={notice} tabIndex={-1} role="status" className="caps-notice caps-notice--success"><CircleCheck aria-hidden="true" strokeWidth={1.75} />{message}</p>}
    {failure && <div role="alert" className="caps-notice caps-notice--danger"><CircleAlert aria-hidden="true" strokeWidth={1.75} />
      <div><p>{failure.message}</p>
        {failure.kind === 'conflict' && <><p>Reload to see their values. Reloading replaces what you typed here.</p>
          <Button onClick={() => void onReload()}>Reload the current limits</Button></>}
        {failure.kind === 'refused' && <p>Your edits are kept.</p>}</div></div>}

    <h2>Daily limits</h2>
    {limits.map(({ key, label, help }) => {
      const value = parsed[key];
      const error = 'error' in value ? value.error : undefined;
      return <Field key={key} label={label} hint={data[key] === null ? undefined : help}>{(id, describedBy) => data[key] === null
        ? <p id={id} className="caps-unused">Not used in this deployment. This limit cannot be changed here.</p>
        : <>
          <div className="caps-money"><span aria-hidden="true">$</span>
            <input id={id} type="text" inputMode="decimal" autoComplete="off" value={text[key]} aria-invalid={error ? true : undefined}
              aria-describedby={[describedBy, error ? `${id}-error` : undefined].filter(Boolean).join(' ') || undefined}
              onChange={event => { setText({ ...text, [key]: event.target.value }); setMessage(''); setFailure(null); }} /></div>
          {error && <span id={`${id}-error`} className="caps-error">{error}</span>}</>}</Field>;
    })}

    <h2>Limits for the assistant’s own work</h2>
    <Field label="Per-run limit (one brain run)" hint={data.per_run_file === null ? undefined : 'The most one run of the assistant can spend. Runs that start after you save use the new limit; a run already going keeps the one it started with.'}>{(id, describedBy) => data.per_run_file === null
      ? <p id={id} className="caps-unused">Not used in this deployment. This limit cannot be changed here.</p>
      : <>
        <div className="caps-money"><span aria-hidden="true">$</span>
          <input id={id} type="text" inputMode="decimal" autoComplete="off" value={run.text} aria-invalid={runError ? true : undefined}
            aria-describedby={[describedBy, runError ? `${id}-error` : undefined, `${id}-default`].filter(Boolean).join(' ')}
            onChange={event => { setRun({ text: event.target.value, useDefault: false }); setMessage(''); setFailure(null); }} /></div>
        {runError && <span id={`${id}-error`} className="caps-error">{runError}</span>}
        <span id={`${id}-default`} className="caps-default">Default from settings: {showDollars(data.per_run_file)}
          {run.useDefault ? ' (in use)' : <Button variant="quiet" aria-label="Use default per-run limit"
            onClick={() => { setRun({ text: toDollarsText(data.per_run_file as number), useDefault: true }); setMessage(''); setFailure(null); }}>Use default</Button>}</span></>}</Field>
    <Field label="Background tasks running at once" hint={data.task_runs_max_file === null ? undefined : 'How many background tasks can run together. Lowering it never stops a task that is running; it only keeps new ones waiting.'}>{(id, describedBy) => data.task_runs_max_file === null
      ? <p id={id} className="caps-unused">Not used in this deployment. This limit cannot be changed here.</p>
      : <>
        <input id={id} type="text" inputMode="numeric" autoComplete="off" value={tasks.text} aria-invalid={tasksError ? true : undefined}
          aria-describedby={[describedBy, tasksError ? `${id}-error` : undefined, `${id}-default`].filter(Boolean).join(' ')}
          onChange={event => { setTasks({ text: event.target.value, useDefault: false }); setMessage(''); setFailure(null); }} />
        {tasksError && <span id={`${id}-error`} className="caps-error">{tasksError}</span>}
        <span id={`${id}-default`} className="caps-default">Default from settings: {data.task_runs_max_file}
          {tasks.useDefault ? ' (in use)' : <Button variant="quiet" aria-label="Use default background-task limit"
            onClick={() => { setTasks({ text: String(data.task_runs_max_file), useDefault: true }); setMessage(''); setFailure(null); }}>Use default</Button>}</span></>}</Field>

    <h2>Clients on the paid plan</h2>
    {data.paid_day !== null && <p className="ui-secondary">These clients use the paid plan’s daily limit. Everyone else uses the trial plan’s limit.</p>}
    {accounts.length === 0 ? (data.paid_day === null ? null : <p className="caps-unused">No clients are on the paid plan.</p>)
      : <ul className="caps-accounts" aria-label="Clients on the paid plan">{accounts.map(name => <li key={name}><span>{name}</span>
        <Button variant="quiet" aria-label={`Remove ${name} from the paid plan`} onClick={() => { setAccounts(accounts.filter(other => other !== name)); setMessage(''); setFailure(null); }}>
          <X aria-hidden="true" strokeWidth={1.75} />Remove</Button></li>)}</ul>}
    {data.paid_day === null ? <p className="caps-unused">This deployment has no paid plan, so no client can be added to it.</p> : <div className="caps-add">
          <Field label="Add a client to the paid plan" hint="Use the client’s account name.">{(id, describedBy) => <>
            <input id={id} type="text" autoComplete="off" value={newAccount} aria-invalid={accountError ? true : undefined}
              aria-describedby={[describedBy, accountError ? `${id}-error` : undefined].filter(Boolean).join(' ') || undefined}
              onChange={event => { setNewAccount(event.target.value); setAccountError(''); }}
              onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); addAccount(); } }} />
            {accountError && <span id={`${id}-error`} className="caps-error">{accountError}</span>}</>}</Field>
          <Button onClick={addAccount}><Plus aria-hidden="true" strokeWidth={1.75} />Add client</Button>
        </div>}

    <div className="caps-save">
      <Button type="submit" variant="primary" disabled={!canSave} aria-busy={busy || undefined}>{busy ? 'Saving' : 'Save limits'}</Button>
      {!dirty && <span className="ui-secondary">No changes yet.</span>}
    </div>

    <Dialog open={confirming} title="Save these spending limits?" onClose={() => { if (!busy) setConfirming(false); }}>
      <p>These limits apply to new work at once. Work already running is not stopped.</p>
      <dl className="caps-changes">
        {changed.map(({ key, label }) => <div key={key}><dt>{label}</dt><dd>{data[key] === null ? 'Not used' : showDollars(data[key] as number)}
          {' → '}<strong>{showDollars((parsed[key] as { micro: number }).micro)}</strong></dd></div>)}
        {runChanged && <div><dt>Per-run limit (one brain run)</dt><dd>{showDollars(data.per_run as number)}{' → '}<strong>{showDollars(runSent ?? (data.per_run_file as number))}</strong>
          {runSent === null && ' (default from settings)'}</dd></div>}
        {tasksChanged && <div><dt>Background tasks running at once</dt><dd>{data.task_runs_max}{' → '}<strong>{tasksSent ?? data.task_runs_max_file}</strong>
          {tasksSent === null && ' (default from settings)'}</dd></div>}
        {accountsChanged && <div><dt>Clients on the paid plan</dt><dd>
          {added.length > 0 && <span>Added: <strong>{added.join(', ')}</strong>. </span>}
          {removed.length > 0 && <span>Removed: <strong>{removed.join(', ')}</strong>. </span>}
          {added.length === 0 && removed.length === 0 && <span>Order changed.</span>}</dd></div>}
      </dl>
      <div className="ui-actions"><Button disabled={busy} onClick={() => setConfirming(false)}>Cancel</Button>
        <Button variant="primary" data-dialog-autofocus disabled={busy} aria-busy={busy || undefined} onClick={() => void save()}>{busy ? 'Saving' : 'Save limits'}</Button></div>
    </Dialog>
  </form>;
}
