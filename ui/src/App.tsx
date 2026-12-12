import { Link, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { getApiAuthRevision, savedTokenDroppedEvent, setRefusalWords } from './api/client';
import { homeClient } from './api/homeClient';
import { useApiAuthRevision } from './hooks/useApiAuthRevision';
import { useAuth } from './hooks/useAuth';
import { useBillingOn, useBillingStatus } from './hooks/useBilling';
import { useCreateAgent } from './hooks/useCreateAgent';
import { whole } from './components/billingFormat';
import { CommandPalette } from './components/CommandPalette';
import { JoinTeam } from './components/JoinTeam';
import { money } from './components/money';
import { isolate, useNumber } from './components/hostPhrases';
import { Breadcrumb } from './components/ui/Breadcrumb';
import { ThemeToggle } from './components/ui/ThemeToggle';
import { UserMenu, type AuthStatus } from './components/ui/UserMenu';
import { Button, Toast } from './components/ui/primitives';
import { extensions } from './extensions';
import {
  BarChart3,
  CircleAlert,
  LayoutGrid,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Search,
  Sparkles,
  Users,
} from 'lucide-react';
import { Logo } from '@agentogami/brand';
import { useLanguage, useScopeAttributes, useText, type MessageKey } from './i18n';
import { InboxLink } from './screens/Inbox';
import { MemberHome } from './screens/MemberHome';

/** The two sign-in notices keep their English wording as the value; the words shown come from the message file. */
const authNotice: Record<AuthStatus, MessageKey> = {
  'Sign-in token saved': 'shell.auth.saved',
  'Signed out': 'shell.auth.signedOut',
  'Sign-out failed': 'auth.signOutFailed',
  'Token not saved': 'auth.tokenNotSaved',
  'Token removed': 'auth.tokenDropped',
};

/** the host sends a refused Google sign-in back to `/?signin_error=<code>`. The code is never shown: each has a plain message
 * (an unknown code gets the general one), and the parameter is removed from the address at once so a reload does not repeat it. */
const signInErrorText: Record<string, MessageKey> = {
  google_cancelled: 'auth.error.google_cancelled',
  google_flow: 'auth.error.google_flow',
  google_refused: 'auth.error.google_refused',
  google_unavailable: 'auth.error.google_unavailable',
  google_unverified: 'auth.error.google_unverified',
  not_invited: 'auth.error.not_invited',
  rate_limited: 'auth.error.rate_limited',
  signup_removed: 'auth.error.signup_removed',
  signup_address: 'auth.error.signup_address',
  signup_closed: 'auth.error.signup_closed',
};
const SIGN_IN_ERROR = 'signin_error';
function useSignInError() {
  const [code, setCode] = useState<string | null>(() => new URLSearchParams(window.location.search).get(SIGN_IN_ERROR));
  useEffect(() => {
    const query = new URLSearchParams(window.location.search);
    if (!query.has(SIGN_IN_ERROR)) return;
    query.delete(SIGN_IN_ERROR);
    const rest = query.toString();
    window.history.replaceState(window.history.state, '', `${window.location.pathname}${rest ? `?${rest}` : ''}${window.location.hash}`);
  }, []);
  return { code, dismiss: () => setCode(null) };
}

export default function App() {
  const authRevision = useApiAuthRevision();
  const [authStatus, setAuthStatus] = useState<AuthStatus | ''>('');
  const t = useText();
  const signInError = useSignInError();
  // The session ended while a page was open (removed from a team, a host restart): the signed-out home says so, instead of a
  // half-loaded page whose calls all fail. Home itself words it (components/SignInNeeded.tsx).
  const { ended } = useAuth();
  const navigate = useNavigate();
  useEffect(() => { if (ended && window.location.pathname !== '/') navigate('/', { replace: true }); }, [ended, navigate]);
  useEffect(() => {
    const show = () => setAuthStatus('Token removed');
    window.addEventListener(savedTokenDroppedEvent, show);
    return () => window.removeEventListener(savedTokenDroppedEvent, show);
  }, []);
  return <>
    <AuthSession key={authRevision} authRevision={authRevision} onAuthStatus={setAuthStatus} signInError={signInError} />
    {authStatus && <Toast message={t(authNotice[authStatus])} onDismiss={() => setAuthStatus('')} />}
  </>;
}

type SignInError = { code: string | null; dismiss: () => void };
function AuthSession({ authRevision, onAuthStatus, signInError }: { authRevision: number; onAuthStatus: (status: AuthStatus) => void; signInError: SignInError }) {
  const inheritedClient = useQueryClient();
  const [queryClient] = useState(() => new QueryClient({ defaultOptions: inheritedClient.getDefaultOptions() }));
  useEffect(() => () => {
    if (getApiAuthRevision() !== authRevision) queryClient.clear();
  }, [authRevision, queryClient]);
  return <QueryClientProvider client={queryClient}>
    <AppShell authRevision={authRevision} onAuthStatus={onAuthStatus} signInError={signInError} />
  </QueryClientProvider>;
}

function LeftRail({ authRevision, inWorkspace }: { authRevision: number; inWorkspace: boolean }) {
  const loc = useLocation();
  const t = useText();
  const num = useNumber();
  const { language } = useLanguage();
  const auth = useAuth();
  const billing = useBillingOn();
  const billingStatus = useBillingStatus();
  const { createNewAgent, creating } = useCreateAgent(authRevision);
  const [override, setOverride] = useState<'expanded' | 'collapsed' | null>(null);

  // Auto-collapse inside an agent workspace so Talk to Brain + Artifact Sheet keeps ~95% width; expand on account views.
  useEffect(() => { setOverride(null); }, [inWorkspace]);
  const collapsed = override ? override === 'collapsed' : inWorkspace;

  const home = useQuery({
    queryKey: ['agent-home', authRevision],
    enabled: auth.loaded && (!auth.google || auth.signedIn),
    retry: false,
    staleTime: 15_000,
    queryFn: ({ signal }) => homeClient.read(signal),
  });
  const list = home.data?.agents ?? [];

  let settledMicro = 0;
  let currency = 'USD';
  let hasSpend = false;
  for (const agent of list) {
    if (agent.spend?.settled && typeof agent.spend.settled.amount === 'number') {
      settledMicro += agent.spend.settled.amount;
      currency = agent.spend.settled.currency || currency;
      hasSpend = true;
    }
  }
  const account = billingStatus.data;
  const hasBillingAccount = Boolean(billing && account && typeof account.available === 'number');
  const creditPct = account?.allowance && account.allowance.total > 0
    ? Math.max(0, Math.min(100, Math.round((account.allowance.remaining / account.allowance.total) * 100)))
    : 100;

  return <aside className="shell-rail" data-collapsed={collapsed ? 'true' : 'false'}>
    <nav aria-label="Main navigation" className="shell-rail-nav">
      <div className="shell-rail-top">
        <button
          type="button"
          className="shell-new-agent-btn"
          disabled={creating}
          aria-busy={creating || undefined}
          aria-label={t('shell.nav.newAgent')}
          title={t('shell.nav.newAgent')}
          onClick={() => void createNewAgent()}
        >
          <Plus aria-hidden="true" />
          <span className="shell-link-label">{creating ? t('shell.nav.creatingAgent') : t('shell.nav.newAgent')}</span>
        </button>

        <div className="shell-rail-primary">
          <Link
            className="shell-link"
            to="/"
            aria-current={loc.pathname === '/' ? 'page' : undefined}
            aria-label={t('shell.nav.home')}
            title={t('shell.nav.home')}
          >
            <Sparkles aria-hidden="true" />
            <span className="shell-link-label">{t('shell.nav.home')}</span>
          </Link>
          <Link
            className="shell-link"
            to="/agents"
            aria-current={loc.pathname === '/agents' ? 'page' : undefined}
            aria-label={t('shell.nav.agents')}
            title={t('shell.nav.agents')}
          >
            <LayoutGrid aria-hidden="true" />
            <span className="shell-link-label">{t('shell.nav.agents')}</span>
            {list.length > 0 && <span className="shell-rail-count nums" aria-hidden="true">{num(list.length)}</span>}
          </Link>
          <InboxLink />
        </div>
      </div>

      <div className="shell-rail-footer">
        <Link
          className="shell-link"
          to="/usage"
          aria-current={loc.pathname === '/usage' ? 'page' : undefined}
          aria-label={t('shell.nav.usage')}
          title={t('shell.nav.usage')}
        >
          <BarChart3 aria-hidden="true" />
          <span className="shell-link-label">{t('shell.nav.usage')}</span>
        </Link>
        {auth.team && auth.bySession && <Link
          className="shell-link"
          to="/settings/team"
          aria-current={loc.pathname === '/settings/team' ? 'page' : undefined}
          aria-label={t('team.menu')}
          title={t('team.menu')}
        >
          <Users aria-hidden="true" />
          <span className="shell-link-label">{t('team.menu')}</span>
        </Link>}
        {!collapsed && auth.signedIn && (hasBillingAccount && account ? (
          <Link className="shell-rail-meter" to="/settings/billing">
            <span className="shell-rail-meter-row">
              <span className="shell-rail-meter-label">
                {t('shell.rail.creditsLabel')}
              </span>
              <span className="shell-rail-meter-val">{whole(language, account.available)}</span>
            </span>
            <progress className="attach-progress" value={creditPct} max={100} />
          </Link>
        ) : hasSpend ? (
          <Link className="shell-rail-meter" to="/usage">
            <span className="shell-rail-meter-row">
              <span className="shell-rail-meter-label">{t('shell.rail.spendLabel')}</span>
              <span className="shell-rail-meter-val"><bdi dir="ltr">{money(settledMicro, currency, language)}</bdi></span>
            </span>
          </Link>
        ) : null)}
      </div>
    </nav>

    <button
      type="button"
      className="shell-rail-toggle"
      aria-label={t(collapsed ? 'shell.rail.expand' : 'shell.rail.collapse')}
      title={t(collapsed ? 'shell.rail.expand' : 'shell.rail.collapse')}
      aria-expanded={!collapsed}
      onClick={() => setOverride(collapsed ? 'expanded' : 'collapsed')}
    >
      {collapsed ? <PanelLeftOpen aria-hidden="true" /> : <PanelLeftClose aria-hidden="true" />}
      <span className="shell-link-label">{t('shell.rail.collapse')}</span>
    </button>
  </aside>;
}

/** A builder's 403 `owner_only` names its next step, ask the account's owner, by their address when the session knows it, in the
 * person's language (api/client.ts `setRefusalWords`; who may do what is unchanged). */
function useRefusalWords() {
  const t = useText();
  const owner = useAuth().teamOwnerEmail;
  useEffect(() => {
    setRefusalWords(code => code !== 'owner_only' ? undefined : owner ? t('team.ownerOnly.named', { email: isolate(owner) }) : t('team.ownerOnly.ask'));
    return () => setRefusalWords(null);
  }, [t, owner]);
}

function AppShell({ authRevision, onAuthStatus, signInError }: { authRevision: number; onAuthStatus: (status: AuthStatus) => void; signInError: SignInError }) {
  const loc = useLocation();
  const t = useText();
  useRefusalWords();
  const scope = useScopeAttributes();
  const { member, loaded } = useAuth();
  const teamChat = /^\/workspaces\/[^/]+\/chat\/?$/.test(loc.pathname);
  const inWorkspace = /^\/workspaces\/[^/]+(?:\/|$)/.test(loc.pathname);
  const [cmdkOpen, setCmdkOpen] = useState(false);
  const cmdkTrigger = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (authRevision > 0) document.querySelector<HTMLButtonElement>('[aria-label="User menu"]')?.focus();
  }, [authRevision]);

  useEffect(() => {
    if (member) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        if (!cmdkOpen && document.querySelector('dialog[open]')) return;
        event.preventDefault();
        setCmdkOpen(open => !open);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [member, cmdkOpen]);

  return <div className="app-shell" {...scope}>
    <a href="#main-content" className="shell-skip">{t('shell.skip')}</a>
    <header className="shell-topbar">
      <Link to="/" className="shell-brand" aria-label={t('shell.brand')}>
        <Logo height={24} />
        <span className="shell-brand-product">{t('shell.brand.product')}</span>
      </Link>
      <span aria-hidden="true" className="shell-topbar-spacer" />
      {!member && !inWorkspace && <button
        ref={cmdkTrigger}
        type="button"
        className="shell-cmdk-btn"
        aria-label={t('shell.cmdk.trigger')}
        onClick={() => setCmdkOpen(true)}
      >
        <Search aria-hidden="true" />
        <span className="shell-cmdk-btn-text">{t('shell.cmdk.trigger')}</span>
        <kbd className="shell-cmdk-kbd" dir="ltr">⌘K</kbd>
      </button>}
      <ThemeToggle />
      <UserMenu onAuthStatus={onAuthStatus} />
    </header>
    {signInError.code !== null && <div role="alert" className="shell-notice">
      <CircleAlert aria-hidden="true" strokeWidth={1.75} /><p>{t(signInErrorText[signInError.code] ?? 'auth.error.generic')}</p>
      <Button variant="quiet" onClick={signInError.dismiss}>{t('ui.dismiss')}</Button>
    </div>}
    {!member && <JoinTeam />}
    <div className="shell-body" data-seat-shell>
      {!member && <LeftRail authRevision={authRevision} inWorkspace={inWorkspace} />}
      <main id="main-content" tabIndex={-1} className="shell-main">
        {!member && <Breadcrumb />}
        {/* Who the person is, a member or not, is known only once the host's session answer is in. A page mounted before that reads
            the owner's data and the host refuses it for a member (403 `member`), so no page mounts until it is known. */}
        {!loaded ? null : member && !teamChat ? <MemberHome /> : <Outlet />}
      </main>
    </div>
    {!member && <CommandPalette open={cmdkOpen} onClose={() => setCmdkOpen(false)} authRevision={authRevision} returnFocus={cmdkTrigger} />}
    {(extensions.shell ?? []).map((Part, index) => <Part key={index} />)}
    {!member && <nav aria-label="Phone navigation" className="shell-phone-nav">
      <Link className="shell-link" to="/" aria-current={loc.pathname === '/' ? 'page' : undefined}>
        <Sparkles aria-hidden="true" /><span>{t('shell.nav.home')}</span>
      </Link>
      <Link className="shell-link" to="/agents" aria-current={loc.pathname === '/agents' ? 'page' : undefined}>
        <LayoutGrid aria-hidden="true" /><span>{t('shell.nav.agents')}</span>
      </Link>
      <InboxLink short />
      <Link className="shell-link" to="/usage" aria-current={loc.pathname === '/usage' ? 'page' : undefined}>
        <BarChart3 aria-hidden="true" /><span>{t('shell.nav.usageShort')}</span>
      </Link>
    </nav>}
  </div>;
}
