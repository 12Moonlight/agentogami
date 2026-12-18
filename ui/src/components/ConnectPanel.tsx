import { Check, CircleAlert, Copy, Download, KeyRound, Plug, Plus, Wifi } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiFixError } from '../api/client';
import { createDeveloperKey, listDeveloperKeys, readConnect, revokeDeveloperKey, testConnection,
  testMcpConnection, type ConnectLimits, type ConnectionTest, type ConnectState, type DeveloperKey } from '../api/developerKeysClient';
import { startLive } from '../api/goLiveClient';
import { useFormat } from '../console/parts';
import { useApiAuthRevision } from '../hooks/useApiAuthRevision';
import { useAuth } from '../hooks/useAuth';
import { useText, type MessageKey } from '../i18n';
import { Badge, Button, Field, Loader, Tabs } from './ui/primitives';
import { useLiveView } from './LivePanel';
import { keptNote, liveErrorLine } from './liveErrorLine';
import { LiveReason } from './LiveReason';
import { answeredByPaymentDialog } from './paymentRefusal';
import { MCP_CLIENTS, mcpSnippets, snippets, type McpClient, type SnippetLanguage } from './connectSnippets';
import './ConnectPanel.css';
import '../chat/bidi.css';

/** The server keeps a key's name to 60 characters (the input stops there, so a longer name is not sent just to be refused). */
export const KEY_NAME_MAX = 60;

/** The words for a refusal or a failed read: the host's 409 codes first, then the status. Every message is Studio's own (the host's
 * `message` is English and is not shown). */
export function connectErrorKey(error: unknown, fallback: MessageKey): MessageKey {
  if (!(error instanceof ApiFixError)) return fallback;
  if (error.status === 409 && error.code === 'key_limit') return 'connect.error.keyLimit';
  if (error.status === 409 && (error.code === 'not_live' || error.code === 'internal_agent' || error.code === 'off')) return `connect.error.${error.code}`;
  if (error.status === 401) return 'connect.error.signin';
  if (error.status === 403) return 'connect.error.owner';
  if (error.status === 404) return 'connect.error.notFound';
  if (error.status === 422) return 'connect.error.name';
  return fallback;
}

export function CopyButton({ text, label }: { text: string; label: string }) {
  const t = useText();
  const [done, setDone] = useState(false);
  const timer = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return <Button aria-label={label} onClick={() => {
    void navigator.clipboard?.writeText(text).then(() => {
      setDone(true); window.clearTimeout(timer.current); timer.current = window.setTimeout(() => setDone(false), 1500);
    }, () => undefined);
  }}>{done ? <Check aria-hidden="true" strokeWidth={1.75} /> : <Copy aria-hidden="true" strokeWidth={1.75} />}{done ? t('connect.copied') : t('connect.copy')}</Button>;
}

export function CopyValue({ label, value, copyLabel, code = false }: { label: string; value: string; copyLabel: string; code?: boolean }) {
  return <div className="connect-fact">
    <span className="connect-fact-label">{label}</span>
    <div className={`connect-copy${code ? ' connect-copy--code' : ''}`}>
      <pre className="connect-value" dir="ltr"><code>{value}</code></pre>
      <CopyButton text={value} label={copyLabel} />
    </div>
  </div>;
}

export function Limits({ limits, children }: { limits: ConnectLimits; /** more limits of the agent, as list items (the daily spending limit) */ children?: ReactNode }) {
  const t = useText();
  const f = useFormat();
  return <div className="connect-block" role="group" aria-label={t('connect.limits.title')}>
    <h4>{t('connect.limits.title')}</h4>
    <ul className="connect-limits">
      <li>{t('connect.limits.runs', { n: f.number(limits.runs_per_minute) })}</li>
      <li>{t('connect.limits.requests', { n: f.number(limits.requests_per_minute) })}</li>
      <li>{t('connect.limits.concurrent', { n: f.number(limits.concurrent_runs) })}</li>
      <li>{t('connect.limits.keys', { n: f.number(limits.max_keys) })}</li>
      {children}
    </ul>
    <p className="connect-note">{t('connect.limits.over')}</p>
  </div>;
}

function KeyRow({ item, workspaceId, canRevoke = true, onRevoked }: { item: DeveloperKey; workspaceId: string; canRevoke?: boolean; onRevoked: () => void }) {
  const t = useText();
  const f = useFormat();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const revoked = item.revoked_at !== null;
  async function revoke() {
    setBusy(true); setError('');
    try { await revokeDeveloperKey(workspaceId, item.id); setConfirming(false); onRevoked(); }
    catch (reason) { setError(t(connectErrorKey(reason, 'connect.error.revoke'))); }
    finally { setBusy(false); }
  }
  return <li className="connect-key" data-revoked={revoked} aria-label={item.name}>
    <div className="connect-key-head">
      <span><span className="connect-key-name" dir="auto">{item.name}</span> <span className="connect-key-hint" dir="ltr">{item.prefix}…{item.hint}</span></span>
      {revoked ? <Badge>{t('connect.keys.revoked', { when: f.when(item.revoked_at) })}</Badge>
        : canRevoke && !confirming && <Button variant="quiet" aria-label={t('connect.keys.revokeFor', { name: item.name })} onClick={() => setConfirming(true)}>{t('connect.keys.revoke')}</Button>}
    </div>
    <dl className="connect-key-facts">
      <div><dt>{t('connect.keys.created')}</dt><dd>{f.when(item.created_at)}</dd></div>
      <div><dt>{t('connect.keys.lastUsed')}</dt><dd>{item.last_used_at ? f.when(item.last_used_at) : t('connect.keys.never')}</dd></div>
      <div><dt>{t('connect.keys.requests')}</dt><dd>{f.number(item.requests_30d)}</dd></div>
      <div><dt>{t('connect.keys.limited')}</dt><dd>{f.number(item.rate_limited_30d)}</dd></div>
    </dl>
    {confirming && !revoked && <div className="connect-confirm" role="group" aria-label={t('connect.keys.revokeFor', { name: item.name })}>
      <p dir="auto">{t('connect.keys.confirm', { name: item.name })}</p>
      <div className="connect-actions">
        <Button disabled={busy} autoFocus onClick={() => setConfirming(false)}>{t('connect.keys.confirmNo')}</Button>
        <Button variant="danger" disabled={busy} aria-busy={busy || undefined} onClick={() => void revoke()}>{t('connect.keys.confirmYes')}</Button>
      </div>
    </div>}
    {error && <p role="alert" className="connect-error">{error}</p>}
  </li>;
}

export function Keys({ workspaceId, limits, onSecret }: { workspaceId: string; limits: ConnectLimits; onSecret: (secret: string) => void }) {
  const t = useText();
  const f = useFormat();
  const revision = useApiAuthRevision();
  const cache = useQueryClient();
  const queryKey = ['developer-keys', revision, workspaceId];
  const keys = useQuery({ queryKey, retry: false, queryFn: ({ signal }) => listDeveloperKeys(workspaceId, signal) });
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // The secret lives only here, in this component's state: not in the query cache, not in storage. A reload, leaving the page or "I have
  // saved it" ends it, and nothing can bring it back.
  const [made, setMade] = useState<{ name: string; secret: string } | null>(null);
  const owner = !useAuth().builder;   // making and revoking keys is the owner's (a builder's request is 403 owner_only)
  async function create(event: FormEvent) {
    event.preventDefault();
    const clean = name.trim();
    if (!clean || busy) return;
    setBusy(true); setError('');
    try {
      const created = await createDeveloperKey(workspaceId, clean);
      setMade({ name: created.key.name, secret: created.secret }); onSecret(created.secret); setName('');
      void cache.invalidateQueries({ queryKey: ['developer-keys'] });
    } catch (reason) {
      // A plan without the developer API answers 402: the payment dialog already shows the server's sentence, so no line here.
      setError(answeredByPaymentDialog(reason) ? '' : t(connectErrorKey(reason, 'connect.error.create'), { max: f.number(limits.max_keys) }));
      void cache.invalidateQueries({ queryKey: ['developer-keys'] });
    } finally { setBusy(false); }
  }
  const rows = keys.data ?? [];
  // Live keys first (newest first as the host lists them), then revoked ones, greyed.
  const ordered = [...rows.filter(row => row.revoked_at === null), ...rows.filter(row => row.revoked_at !== null)];
  return <div className="connect-block" role="group" aria-label={t('connect.keys.title')}>
    <h4><KeyRound aria-hidden="true" strokeWidth={1.75} />{t('connect.keys.title')}</h4>
    {!owner && <p className="connect-note">{t('connect.keys.ownerOnly')}</p>}
    {owner && <form className="connect-form" aria-label={t('connect.keys.create')} onSubmit={event => void create(event)}>
      <Field label={t('connect.keys.name')} hint={`${t('connect.keys.nameHint')} ${t('connect.keys.upTo', { max: f.number(limits.max_keys) })}`}>{(id, hint) =>
        <input id={id} aria-describedby={hint} value={name} maxLength={KEY_NAME_MAX} autoComplete="off" onChange={event => setName(event.target.value)} />}</Field>
      <Button type="submit" variant="primary" disabled={!name.trim() || busy} aria-busy={busy || undefined}>
        <Plus aria-hidden="true" strokeWidth={1.75} />{busy ? t('connect.keys.creating') : t('connect.keys.create')}</Button>
    </form>}
    {error && <p role="alert" className="connect-error" dir="auto">{error}</p>}
    {made && <div className="connect-made" role="status" aria-label={t('connect.keys.madeSecret')}>
      <p className="connect-made-title" dir="auto">{t('connect.keys.made', { name: made.name })}</p>
      <CopyValue label={t('connect.keys.madeSecret')} value={made.secret} copyLabel={t('connect.copySecret')} />
      <p className="connect-note">{t('connect.keys.madeNote')}</p>
      <div className="connect-actions"><Button onClick={() => { setMade(null); onSecret(''); }}>{t('connect.keys.done')}</Button></div>
    </div>}
    {keys.isPending ? <Loader label={t('connect.keys.loading')} />
      : keys.isError ? <div role="alert"><p className="connect-error">{t(connectErrorKey(keys.error, 'connect.error.load'))}</p>
        <Button onClick={() => void keys.refetch()}>{t('connect.retry')}</Button></div>
      : ordered.length === 0 ? <p className="connect-note">{t('connect.keys.none')}</p>
      : <ul className="connect-keys" aria-label={t('connect.keys.list')}>{ordered.map(item =>
        <KeyRow key={item.id} item={item} workspaceId={workspaceId} canRevoke={owner} onRevoked={() => { void cache.invalidateQueries({ queryKey: ['developer-keys'] }); }} />)}</ul>}
  </div>;
}

export function Examples({ baseUrl, model }: { baseUrl: string; model: string }) {
  const t = useText();
  const [language, setLanguage] = useState<SnippetLanguage>('curl');
  const code = snippets(baseUrl, model);
  const names: Record<SnippetLanguage, string> = { curl: 'curl', python: 'Python', javascript: 'JavaScript' };
  return <div className="connect-block" role="group" aria-label={t('connect.code.title')}>
    <h4>{t('connect.code.title')}</h4>
    <Tabs label={t('connect.code.label')} value={language} onChange={value => setLanguage(value as SnippetLanguage)}
      tabs={(Object.keys(names) as SnippetLanguage[]).map(key => ({ value: key, label: names[key],
        content: <CopyValue label={names[key]} value={code[key]} copyLabel={t('connect.copySnippet')} code />}))} />
    <p className="connect-note">{t('connect.code.user')}</p>
    <p className="connect-note">{t('connect.code.env')}</p>
  </div>;
}

/**  phase 2 (spec decisions 7 and 8): the MCP address and one config per app. With no `mcp_url` the host has not turned MCP on for this
 * agent, and the panel says so in plain words instead of showing an address that does not answer. */
export function McpExamples({ mcpUrl, slug }: { mcpUrl: string | null; slug: string }) {
  const t = useText();
  const [client, setClient] = useState<McpClient>('claude-code');
  if (!mcpUrl) return <div className="connect-block" role="group" aria-label={t('connect.mcp.title')} data-mcp="off">
    <h4>{t('connect.mcp.title')}</h4>
    <p className="connect-note">{t('connect.mcp.off')}</p>
  </div>;
  const code = mcpSnippets(mcpUrl, slug);
  const names: Record<McpClient, string> = { 'claude-code': 'Claude Code', 'claude-desktop': 'Claude Desktop', cursor: 'Cursor', vscode: 'VS Code',
    windsurf: 'Windsurf', python: t('connect.mcp.python'), generic: t('connect.mcp.generic') };
  function downloadMcpJson() {
    const blob = new Blob([`${code.cursor}\n`], { type: 'application/json' });
    const href = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = href;
    anchor.download = '.mcp.json';
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(href), 1000);
  }
  return <div className="connect-block" role="group" aria-label={t('connect.mcp.title')} data-mcp="on">
    <h4>{t('connect.mcp.title')}</h4>
    <p className="connect-note">{t('connect.mcp.intro')}</p>
    <Tabs label={t('connect.mcp.label')} value={client} onChange={value => setClient(value as McpClient)}
      tabs={MCP_CLIENTS.map(key => ({ value: key, label: names[key],
        content: <>
          <p className="connect-note">{t(`connect.mcp.where.${key}` as MessageKey)}</p>
          <CopyValue label={names[key]} value={code[key]} copyLabel={t('connect.copySnippet')} code />
          {(key === 'claude-code' || key === 'cursor' || key === 'windsurf') && <div className="connect-actions">
            <Button variant="secondary" onClick={downloadMcpJson}><Download aria-hidden="true" strokeWidth={1.75} />{t('connect.mcp.download')}</Button>
          </div>}
        </> }))} />
    <p className="connect-note">{t('connect.mcp.env')}</p>
    <p className="connect-note">{t('connect.mcp.tools')}</p>
  </div>;
}

function checkMessage(result: ConnectionTest, mcp: boolean, t: ReturnType<typeof useText>): string {
  if (result.kind === 'ok') {
    if (mcp) return result.model ? t('connect.test.mcpOk', { name: result.model }) : t('connect.test.mcpOkPlain');
    return result.model ? t('connect.test.ok', { model: result.model }) : t('connect.test.okPlain');
  }
  return result.kind === 'wrong_key' ? t('connect.test.wrongKey') : result.kind === 'forbidden' ? t('connect.test.forbidden') : result.kind === 'no_mcp' ? t('connect.test.noMcp')
    : result.kind === 'limited' ? t('connect.test.limited') : result.kind === 'unreachable' ? t('connect.test.unreachable') : t('connect.test.unavailable');
}

export function TestConnection({ baseUrl, mcpUrl, secret }: { baseUrl: string; mcpUrl: string | null; secret: string }) {
  const t = useText();
  const [key, setKey] = useState('');
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<{ api: ConnectionTest; mcp: ConnectionTest | null } | null>(null);
  const last = useRef('');
  // A key just made is put in the box for the person (and taken out again when they say they saved it).
  useEffect(() => {
    const previous = last.current;
    last.current = secret;
    if (secret) setKey(secret); else if (previous) setKey(current => current === previous ? '' : current);
  }, [secret]);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);
  async function run(event: FormEvent) {
    event.preventDefault();
    if (!key.trim() || running) return;
    abort.current?.abort();
    const controller = new AbortController(); abort.current = controller;
    setRunning(true); setResult(null);
    // The API and, when the agent serves MCP, the MCP `initialize`: two checks, each told on its own line.
    const [api, mcp] = await Promise.all([testConnection(baseUrl, key, controller.signal), mcpUrl ? testMcpConnection(mcpUrl, key, controller.signal) : Promise.resolve(null)]);
    if (controller.signal.aborted) return;
    setResult({ api, mcp }); setRunning(false);
  }
  const lines = !result ? [] : [{ id: 'api', label: t('connect.test.labelApi'), outcome: result.api, mcp: false },
    ...(result.mcp ? [{ id: 'mcp', label: t('connect.test.labelMcp'), outcome: result.mcp, mcp: true }] : [])];
  return <div className="connect-block connect-test" role="group" aria-label={t('connect.test.title')}>
    <h4><Wifi aria-hidden="true" strokeWidth={1.75} />{t('connect.test.title')}</h4>
    <form className="connect-form" onSubmit={event => void run(event)}>
      <Field label={t('connect.test.key')} hint={t('connect.test.keyHint')}>{(id, hint) =>
        <input id={id} aria-describedby={hint} dir="ltr" type="password" autoComplete="new-password" spellCheck={false} value={key}
          onChange={event => { setKey(event.target.value); setResult(null); }} />}</Field>
      <Button type="submit" disabled={!key.trim() || running} aria-busy={running || undefined}>{running ? t('connect.test.running') : t('connect.test.run')}</Button>
    </form>
    {lines.map(line => line.outcome.kind === 'ok'
      ? <p key={line.id} role="status" className="connect-ok" dir="auto" data-check={line.id}><Check aria-hidden="true" strokeWidth={1.75} />
        {lines.length > 1 && <strong className="connect-check-label">{line.label}</strong>}{checkMessage(line.outcome, line.mcp, t)}</p>
      : <p key={line.id} role="alert" className="connect-error" dir="auto" data-check={line.id}><CircleAlert aria-hidden="true" strokeWidth={1.75} />
        {lines.length > 1 && <strong className="connect-check-label">{line.label}</strong>}{checkMessage(line.outcome, line.mcp, t)}</p>)}
  </div>;
}

/** What the host says when an agent has no developer address yet (`GET .../connect` is not `ready`): not switched on here, not live, internal, or
 * started before developer access existed (then one click starts it again, with the same version and websites). Used by the Connect panel
 * and by the Use your agent tab, so the words and the Start button are one. */
export function ConnectNotReady({ workspaceId, state, onStarted }: { workspaceId: string; state: Exclude<ConnectState, 'ready'>; onStarted: () => void }) {
  const t = useText();
  const revision = useApiAuthRevision();
  const cache = useQueryClient();
  const live = useLiveView(workspaceId);
  const [busy, setBusy] = useState(false);
  const [startError, setStartError] = useState('');
  async function start() {
    setBusy(true); setStartError('');
    try {
      const next = await startLive(workspaceId, live.data?.allowed_origins ?? []);
      cache.setQueryData(['golive', revision, workspaceId], next);
    } catch (reason) {
      setStartError(liveErrorLine(reason, t('live.error')));
      void cache.invalidateQueries({ queryKey: ['golive', revision, workspaceId] });
    } finally { setBusy(false); onStarted(); }
  }
  const starting = live.data !== undefined && ['starting', 'waiting'].includes(live.data.status);
  return <div className="connect-state" role="status">
    {state === 'off' && <><h4>{t('connect.state.off.title')}</h4><p>{t('connect.state.off.body')}</p></>}
    {state === 'not_live' && live.data?.status === 'stopped' && <><h4>{t('connect.state.stopped.title')}</h4><p>{t('connect.state.stopped.body')}</p></>}
    {state === 'not_live' && live.data?.status !== 'stopped' && <><h4>{t('connect.state.not_live.title')}</h4><p>{t('connect.state.not_live.body')}</p>
      <Link to={`/workspaces/${encodeURIComponent(workspaceId)}/agent/design`}>{t('connect.state.not_live.link')}</Link></>}
    {state === 'internal_agent' && <><h4>{t('connect.state.internal.title')}</h4><p>{t('connect.state.internal.body')}</p></>}
    {state === 'restart_needed' && <><h4>{t('connect.state.restart.title')}</h4><p>{t('connect.state.restart.body')}</p>
      {starting ? <p>{t('connect.state.restart.starting')}</p>
        : <Button variant="primary" disabled={busy || !live.data} aria-busy={busy || undefined} onClick={() => void start()}>{t('connect.state.restart.start')}</Button>}
      {startError ? <p role="alert" className="connect-error" dir="auto">{startError}</p>
        : keptNote(live.data) && <LiveReason view={live.data!} role="alert" className="connect-error" />}</>}
  </div>;
}

/** The connect answer (`GET .../connect`), read again each time the agent's live state moves (started, stopped, failed). A start or a stop
 * answers "starting" or "stopping" before the server's connect answer has changed, so a read at the click alone keeps the old state; the
 * live view is asked again every 3 s while it moves, and its settled state is what makes the API and MCP cards follow. */
export function useConnectView(workspaceId: string) {
  const revision = useApiAuthRevision();
  const live = useLiveView(workspaceId);
  const connect = useQuery({ queryKey: ['connect', revision, workspaceId], retry: false, queryFn: ({ signal }) => readConnect(workspaceId, signal) });
  const liveStatus = live.data?.status;
  const seen = useRef(liveStatus);
  const { refetch } = connect;
  useEffect(() => {
    const before = seen.current;
    seen.current = liveStatus;
    if (before !== undefined && before !== liveStatus) void refetch();   // not the first answer: only a move
  }, [liveStatus, refetch]);
  return connect;
}

/**  phase 1 (decision 8): where a person gets what their software needs to call this
 * agent. It shows the host's answer and nothing else: the five states of `GET .../connect`, and in `ready` the address, the keys, the limits,
 * the examples and a "Test connection". A key's secret is shown once. An internal agent has no developer keys. */
export function ConnectPanel({ workspaceId, headingLevel = 3, showTitle = true }: { workspaceId: string; headingLevel?: 2 | 3; showTitle?: boolean }) {
  const t = useText();
  const connect = useConnectView(workspaceId);
  const [secret, setSecret] = useState('');
  const view = connect.data;
  const H = `h${headingLevel}` as 'h2' | 'h3';
  const heading = !showTitle ? null : <H><Plug aria-hidden="true" strokeWidth={1.75} />{t('connect.title')}</H>;
  const label = t('connect.title');

  if (connect.isPending) return <section className="connect" aria-label={label} aria-busy="true">{heading}<Loader label={t('connect.loading')} /></section>;
  if (!view) return <section className="connect" aria-label={label}>{heading}
    <div role="alert"><p className="connect-error">{t(connectErrorKey(connect.error, 'connect.error.load'))}</p>
      <Button onClick={() => void connect.refetch()}>{t('connect.retry')}</Button></div></section>;

  if (view.state !== 'ready') return <section className="connect" aria-label={label} data-state={view.state}>{heading}
    <p className="connect-intro">{t('connect.intro')}</p>
    <ConnectNotReady workspaceId={workspaceId} state={view.state} onStarted={() => void connect.refetch()} />
  </section>;

  // `ready`: the reader has checked that the address, the agent and the limits are all present.
  const agent = view.agent!;
  const baseUrl = view.base_url!;
  return <section className="connect" aria-label={label} data-state="ready">{heading}
    <p className="connect-intro">{t('connect.intro')}</p>
    <div className="connect-facts" role="group" aria-label={t('connect.address.title')}>
      <CopyValue label={t('connect.address.baseUrl')} value={baseUrl} copyLabel={t('connect.copyBase')} />
      <CopyValue label={t('connect.address.model')} value={agent.model} copyLabel={t('connect.copyModel')} />
      {view.mcp_url && <CopyValue label={t('connect.address.mcpUrl')} value={view.mcp_url} copyLabel={t('connect.copyMcp')} />}
      <p className="connect-note">{t('connect.address.hint')}</p>
    </div>
    <Keys workspaceId={workspaceId} limits={view.limits!} onSecret={setSecret} />
    <Limits limits={view.limits!} />
    <Examples baseUrl={baseUrl} model={agent.model} />
    <McpExamples mcpUrl={view.mcp_url} slug={agent.slug} />
    <TestConnection baseUrl={baseUrl} mcpUrl={view.mcp_url} secret={secret} />
  </section>;
}
