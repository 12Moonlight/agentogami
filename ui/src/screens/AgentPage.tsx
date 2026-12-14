import { BrandMark } from '@agentogami/brand';
import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, Navigate, useLocation, useNavigate, useParams } from 'react-router-dom';
import { homeClient } from '../api/homeClient';
import { kernelRunClient } from '../api/kernelRunClient';
import { useApiAuthRevision } from '../hooks/useApiAuthRevision';
import { useReadsAllowed } from '../hooks/useAuth';
import { SignInNeeded } from '../components/SignInNeeded';
import { Button, ErrorState, Loader } from '../components/ui/primitives';
import { ConversationsTab } from '../components/ConversationsTab';
import { AgentTabs } from '../components/AgentTabs';
import { StatusStrip } from '../components/StatusStrip';
import { GoLiveMenu } from '../components/GoLiveMenu';
import { GoLiveInHeader } from '../components/cards/useGoLive';
import { AgentModelPill } from '../components/AgentModel';
import { destinationOf, movedSearch, TAB_WORDS, TABS } from '../components/agentDestinations';
import { TrySampleData } from '../components/TrySampleData';
import { readStarters } from '../api/qualityClient';
import { readPurpose } from '../api/purposeClient';
import { RunConsole } from './RunConsole';
import { useBreakpoint } from '../hooks/useBreakpoint';
import { shownAgentName } from '../hooks/agentName';
import { useScopeAttributes, useText, type MessageKey } from '../i18n';
import { Studio } from './Studio';
import { AgentSettings } from './AgentSettings';
import { UseYourAgent } from '../components/UseYourAgent';
import { AgentAdvanced } from './AgentAdvanced';
import './AgentPage.css';
import '../chat/bidi.css';

/** Studio redesign slice 5: three destinations, Talk (the conversation's address, /agent/design), Conversations and Settings,
 * and Advanced (/agent/advanced/<section>) for everything technical, for everyone, from one link at the bottom of Settings. Every older
 * address opens where its content went (components/agentDestinations.ts), with its query kept. Advanced words stay English (05.57). */

/** A bar where the agent's name will be, while the Agents list is being read (a status for a screen reader, no words on screen). */
function PendingName({ label }: { label?: string }) {
  return label ? <span role="status" aria-label={label} className="agent-page-name-pending" /> : <span aria-hidden="true" className="agent-page-name-pending" />;
}

/** The agent's tile: the first letter of its name on the action colour's soft tint (a picture, not a word: the name is the title beside it). */
function AgentTile({ name }: { name: string | null }) {
  const letter = name ? Array.from(name.trim())[0]?.toLocaleUpperCase() ?? '' : '';
  return <span className="agent-page-tile" aria-hidden="true" dir="auto">{letter}</span>;
}

/** What the agent does, in one line: the designer's recorded understanding of its purpose (the same read as the purpose question, so
 * the cache is shared). Shown only when there is one; a read that fails or is not allowed shows nothing (it is a description, not a state). */
function AgentPurpose({ workspaceId }: { workspaceId: string }) {
  const revision = useApiAuthRevision();
  const purpose = useQuery({ queryKey: ['purpose', revision, workspaceId], retry: false, queryFn: ({ signal }) => readPurpose(workspaceId, signal) });
  const text = purpose.data?.understanding?.trim();
  if (!text) return null;
  return <p className="agent-page-purpose bidi-auto" dir="auto" translate="no" title={text}>{text}</p>;
}

/** 05.25 / ,. Hermes DESIGN.md:46-62: durable destinations,
 * working context, one action and state shared by every entry point. */
export function AgentPage() {
  const { id = '' } = useParams();
  const t = useText();
  // Signed out (never signed in, or the session ended: a builder the owner removed): the agent's page would only collect 401s, so
  // the calm signed-out panel is shown instead, with the way back in; nothing is asked of the host. Until the host has said who is
  // here (a Google session is read once per page), the page waits rather than starting reads it may have to drop.
  const { allowed, signedOut } = useReadsAllowed();
  if (signedOut) return <div className="not-found"><SignInNeeded title={t('home.unavailable')} signedOut={t('home.signedOut')} withSignIn /></div>;
  if (!allowed) return <Loader label={t('agent.finding')} />;
  return <AgentWorkspace key={id} workspaceId={id} />;
}

function AgentWorkspace({ workspaceId }: { workspaceId: string }) {
  const { tab: param, section } = useParams();
  const tab = section !== undefined ? 'advanced' : param ?? 'design';
  const destination = destinationOf(tab, section);
  const revision = useApiAuthRevision();
  const t = useText();
  const scope = useScopeAttributes();
  const agents = useQuery({ queryKey: ['agent-home', revision], queryFn: ({ signal }) => homeClient.read(signal), retry: false });
  // N2: no name is shown until the Agents list has answered ("Your agent" was shown for a moment, then replaced); only the host's
  // placeholder "New agent" is shown in the person's language, never translating an English name that happens to match a host prefix.
  const listed = agents.data?.agents.find(agent => agent.workspace_id === workspaceId)?.name;
  const name = agents.isPending ? null : listed !== undefined ? shownAgentName(listed, t) : t('blueprint.title');
  const location = useLocation();
  const navigate = useNavigate();
  const cache = useQueryClient();
  // REVIEW.md Phase B, B3, and spec 05.25 (product-ux.md): where the brain's panel is depends on the screen: a pane beside the page (desktop,
  // 1024 and up), a drawer from the inline-end edge with a scrim (tablet), a bottom sheet (phone). On the Design tab the brain IS the page.
  // Elsewhere the pane is collapsed by default and remembered per agent in browser storage (`remembered`, desktop only, the key the page
  // always used); a drawer or a sheet is opened for the moment (`transient`) and closes when the tab changes, so it is never remembered.
  const storageKey = `agentogami:ask-brain:${workspaceId}`;
  const breakpoint = useBreakpoint();
  const [remembered, setRemembered] = useState(() => {
    try { return localStorage.getItem(storageKey) === 'open'; } catch { return false; }   // storage is optional: blocked or full, the pane starts collapsed
  });
  const [transient, setTransient] = useState(false);
  const placement = tab === 'design' ? 'main' : breakpoint === 'desktop' ? 'pane' : breakpoint === 'tablet' ? 'drawer' : 'sheet';
  const overlay = placement === 'drawer' || placement === 'sheet';
  const open = overlay ? transient : remembered;
  const brainShown = placement === 'main' || open;
  const overlayOpen = overlay && brainShown;
  const asker = useRef<HTMLButtonElement>(null);
  const opener = useRef<Element | null>(null);   // the control that opened a drawer or a sheet: the focus goes back to it
  const closeBrain = useRef(() => undefined as void);
  useEffect(() => { setTransient(false); }, [tab]);
  // Mount the designer's conversation on its first intentional visit, then retain it.
  // A hidden, never-used composer must not receive attachments for another chat.
  const visited = useRef({ brain: false });
  if (tab === 'design' || brainShown) visited.current.brain = true;
  closeBrain.current = () => setTransient(false);
  function remember(value: boolean) {
    setRemembered(value);
    try { localStorage.setItem(storageKey, value ? 'open' : 'closed'); } catch { /* Storage is optional. */ }
  }
  function toggle() {
    if (!open) opener.current = document.activeElement;
    if (overlay) setTransient(value => !value); else remember(!remembered);
  }
  // 05.54: Improve, Review new cases and Add my questions are brain requests. A click opens the pane and drafts
  // the request; the person reads it and presses Send. Nothing is sent, started or focused without that click.
  const [draft, setDraft] = useState<string | null>(null);
  function askBrain(request: string) {
    visited.current.brain = true;
    if (!open) opener.current = document.activeElement;
    if (overlay) setTransient(true); else remember(true);
    setDraft(request);
  }
  useEffect(() => {
    if (draft === null) return;
    let tries = 0;
    const place = () => {
      const box = document.querySelector<HTMLTextAreaElement>('#agent-brain-pane textarea[aria-label="Message your designer"]');
      if (!box) return ++tries >= 40;
      const text = box.value.trim() ? `${box.value}\n\n${draft}` : draft;
      // React tracks the value through the native setter; assigning .value alone would not reach its state.
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(box, text);
      box.dispatchEvent(new Event('input', { bubbles: true }));
      box.focus();
      return true;
    };
    if (place()) { setDraft(null); return; }
    const timer = window.setInterval(() => { if (place()) { window.clearInterval(timer); setDraft(null); } }, 100);
    return () => window.clearInterval(timer);
  }, [draft]);
  /** The strip's suggestion ("Go ahead with what you have"): the words go into the designer's message box, never sent by themselves. */
  function fillComposer(text: string) {
    if (tab === 'design') {
      const box = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message your designer"]');
      if (!box) return;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(box, text);
      box.dispatchEvent(new Event('input', { bubbles: true }));
      box.focus();
    } else askBrain(text);
  }
  // A drawer or a sheet takes the screen: what is behind it cannot be reached (inert) until it closes, and the focus goes in (the close
  // button, unless a drafted request already put it in the message box) and comes back to the button that opened it.
  useEffect(() => {
    if (!overlayOpen) return;
    const behind = [...document.querySelectorAll<HTMLElement>('.shell-topbar, .shell-rail, .shell-phone-nav, .shell-breadcrumb, .shell-skip, '
      + '.agent-page > :not(.agent-page-content), .agent-page-content > :not(#agent-brain-pane):not(.agent-brain-scrim)')];
    for (const element of behind) element.setAttribute('inert', '');
    const frame = requestAnimationFrame(() => {
      const pane = document.getElementById('agent-brain-pane');
      if (pane && !pane.contains(document.activeElement)) pane.querySelector<HTMLElement>('.agent-brain-close')?.focus();
    });
    // Esc closes it from anywhere (the focus may not have reached the panel yet, or may be on the page's own scroll area).
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('dialog[open]')) return;   // a dialog inside it closes first
      event.preventDefault(); closeBrain.current();
    };
    document.addEventListener('keydown', onKey);
    return () => {
      cancelAnimationFrame(frame); document.removeEventListener('keydown', onKey); for (const element of behind) element.removeAttribute('inert');
      // Back to the control that opened it ("Ask the brain", "Try on sample data", Improve, ...) if it is still there, else to "Ask the brain".
      const back = opener.current;
      if (back instanceof HTMLElement && back.isConnected && back !== document.body) back.focus(); else asker.current?.focus();
      opener.current = null;
    };
  }, [overlayOpen]);
  const starters = useQuery({ queryKey: ['quality-starters', revision, workspaceId], retry: false, enabled: destination.kind === 'try',
    queryFn: ({ signal }) => readStarters(workspaceId, signal) });
  const root = `/workspaces/${encodeURIComponent(workspaceId)}/agent/`;
  // An older address opens where its content went, its query and its place on the page kept (a bare `run` keeps its meaning: the Try's own
  // run, else the designer's).
  if (destination.kind === 'redirect') return <Navigate replace to={`${root}${destination.to}${movedSearch(tab, location.search)}${location.hash}`} state={location.state} />;
  // The side sheet's old "Use your agent" tab (`?sheet=connect`): its content is the Use your agent tab, and Go live is the header's
  if (tab === 'design' && new URLSearchParams(location.search).get('sheet') === 'connect') return <Navigate replace to={`${root}use`} state={location.state} />;
  // The try page reads a bare `run` itself (RunConsole): a redirect here would remount the console and drop a pending send (T05.32).
  const search = location.search;
  const shown = TABS.map(key => ({ key: key as string, label: t(TAB_WORDS[key] as MessageKey), advanced: false, more: false }));
  const current = destination.kind === 'advanced'
    ? { key: 'advanced', label: `${t('settings.advanced')} · ${t(`advanced.${destination.section}` as MessageKey)}`, advanced: false, more: false }
    : destination.kind === 'try' ? { key: 'try', label: t('tab.try'), advanced: false, more: false }
    : shown.find(item => item.key === tab)!;
  const askButton = <Button ref={asker} variant="ai" className="bm-hover" aria-expanded={brainShown} aria-controls="agent-brain-pane" onClick={toggle}><BrandMark size={16} mono state={"static"} aria-hidden="true" /><span className="agent-ask-label">{t('agent.askBrain')}</span></Button>;
  // the try console's own page (not a tab; the try card in Talk opens it). Its heading, sample data, hint and "Ask the brain" are the
  // top of its scroll area (RunConsole puts them there); the feedback switch is Advanced › Feedback settings now.
  const tryIntro = <div className="agent-try-intro">
    <div className="agent-try-header"><h2>{t('tab.try')}</h2>{askButton}</div>
    {/* 05.25: an action, so it is in both views. It asks the designer; it starts nothing itself. */}
    <TrySampleData workspaceId={workspaceId} onAsk={askBrain} />
    <p>{t('try.hint')}</p>
  </div>;
  return <GoLiveInHeader.Provider value={true}><section className="agent-page" aria-label="Agent page" {...scope}>
    <nav aria-label="Breadcrumb" className="shell-breadcrumb"><ol>
      <li><Link to="/">{t('agent.breadcrumb.agents')}</Link></li>
      <li><Link to={`${root}design${search}`} dir="auto" className="bidi-auto">{name ?? <PendingName />}</Link></li>
      {/* the try page belongs to Talk to Brain (its tab stays marked as the section): the trail says so, with the way back */}
      {destination.kind === 'try' && <li><Link to={`${root}design${search}`}>{t(TAB_WORDS.design as MessageKey)}</Link></li>}
      <li><span aria-current="page">{current.label}</span></li>
    </ol></nav>
    {/* New look: one identity row (the agent's tile, its name with the model it answers with, what it does in one line, and the page's
        own action at the end), then the true state and the one thing to do now as a quiet line under it, not a box. */}
    <header className="agent-page-heading">
      <div className="agent-page-identity">
        <AgentTile name={name} />
        <div className="agent-page-names">
          <div className="agent-page-title"><h1 dir="auto" className="bidi-auto" aria-busy={name === null}>{name ?? <PendingName label={t('agent.finding')} />}</h1>
            <AgentModelPill workspaceId={workspaceId} /></div>
          <AgentPurpose workspaceId={workspaceId} />
        </div>
        {/* the page's own actions: Ask the brain (off Talk, where the brain is the page) and the one Go live, on every tab */}
        <div className="agent-page-actions">{tab !== 'design' && tab !== 'try' && askButton}<GoLiveMenu workspaceId={workspaceId} /></div>
      </div>
      {/* Studio redesign slice 2: the true state, in place of the version badges; the header's Go live holds the go-live click. */}
      <StatusStrip workspaceId={workspaceId} onFill={fillComposer} goLiveInHeader /></header>
    <AgentTabs current={tab} section={destination.kind === 'try' ? 'design' : undefined} items={shown.map(item => ({ ...item, href: `${root}${item.key}${search}` }))} />
    <div className="agent-page-content" data-placement={placement} data-tab={tab}>
      <div className="agent-main" hidden={tab === 'design'}>
        <div className="agent-tab-content" data-wide={tab === 'use' || undefined} hidden={tab === 'design' || tab === 'try'}>
          {/* 05.58 / , the live agent's conversations, the inbox. */}
          {tab === 'conversations' && <><h2>{current.label}</h2><ConversationsTab key={location.search} workspaceId={workspaceId} onAsk={askBrain} /></>}
          {/* `?how=` opens one way's how-to (the header's Go live menu links here): a new one opens it again */}
          {tab === 'use' && <UseYourAgent key={new URLSearchParams(search).get('how') ?? ''} workspaceId={workspaceId} onAsk={askBrain} />}
          {/* slice 5: where people reach it, what it knows, versions, run it yourself, Delete, and the one Advanced link */}
          {tab === 'settings' && <AgentSettings workspaceId={workspaceId} onAsk={askBrain} onDeleted={() => {
            void cache.invalidateQueries({ queryKey: ['agent-home'] });
            navigate('/');
          }} />}
          {destination.kind === 'advanced' && <AgentAdvanced workspaceId={workspaceId} section={destination.section} onAsk={askBrain} />}
        </div>
        {destination.kind === 'try' && <div className="agent-try-pane"><RunConsole embedded starters={starters.data?.questions} intro={tryIntro} /></div>}
      </div>
      {overlayOpen && <div className="agent-brain-scrim" aria-hidden="true" onClick={toggle} />}
      <div id="agent-brain-pane" className="agent-brain-pane" data-placement={placement} hidden={!brainShown}
        {...(overlayOpen ? { role: 'dialog', 'aria-modal': true, 'aria-label': t('agent.askBrain') } : {})}>
        {placement !== 'main' && <div className="agent-brain-bar">
          <Button variant="quiet" className="agent-brain-close" onClick={toggle}>{t('agent.closeBrain')}</Button></div>}
        {visited.current.brain && <Studio agentPage proposalVisible={tab === 'design'} tryCard={destination.kind !== 'try'} />}
      </div>
    </div>
  </section></GoLiveInHeader.Provider>;
}

/** The oldest addresses (/workspaces/<id>, /studio, /try, /operate/<tab>): the same table as the agent page's own (agentDestinations.ts). */
export function AgentRouteRedirect({ destination }: { destination?: string }) {
  const { id = '', tab = 'documents' } = useParams();
  const location = useLocation();
  const from = destination ?? tab;
  const found = destinationOf(from);
  const target = found.kind === 'redirect' ? found.to : found.kind === 'tab' ? found.tab : found.kind === 'try' ? 'try' : `advanced/${found.section}`;
  return <Navigate replace to={`/workspaces/${encodeURIComponent(id)}/agent/${target}${movedSearch(from, location.search)}${location.hash}`} state={location.state} />;
}

export function LegacyAgentRedirect() {
  const { id = '' } = useParams();
  const revision = useApiAuthRevision();
  const location = useLocation();
  const t = useText();
  const scope = useScopeAttributes();
  const binding = useQuery({ queryKey: ['native-agent-workspace', revision, id], retry: false,
    queryFn: ({ signal }) => kernelRunClient.workspaces(signal) });
  const workspaceId = binding.data?.workspaces.find(row => row.client_agent_id === id)?.workspace_id;
  // A workspace id in the address (the Agent page's own id, which people copy) opens that agent's own page, not the old Try address.
  if (binding.data?.workspaces.some(row => row.workspace_id === id)) return <Navigate replace to={{ pathname: `/workspaces/${encodeURIComponent(id)}/agent/design`,
    search: location.search }} state={location.state} />;
  const search = new URLSearchParams(location.search);
  if (search.has('run')) { search.set('try_run', search.get('run')!); search.delete('run'); }
  if (typeof workspaceId === 'string') return <Navigate replace to={{ pathname: `/workspaces/${encodeURIComponent(workspaceId)}/agent/try`, search: search.toString() }} state={location.state} />;
  return binding.isLoading ? <Loader label={t('agent.finding')} /> : <div {...scope}><ErrorState title={t('agent.unavailable')} description={t('agent.unavailableText')} /></div>;
}
