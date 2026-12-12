import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { Globe, MessageSquare } from 'lucide-react';
import { setPublicLink, startLive, teamChatPath, type LiveView } from '../api/goLiveClient';
import { useApiAuthRevision } from '../hooks/useApiAuthRevision';
import { useAuth } from '../hooks/useAuth';
import { useText } from '../i18n';
import { liveErrorLine } from './liveErrorLine';
import { Button, ConfirmDialog } from './ui/primitives';

/** where a person talks to a live team agent: its team chat in Studio, which opens only while they are signed in to the agent's
 * account (today an account is one person, so it is the owner's own chat). `ready` gives the link; `restart_needed` (served before
 * ) says so with the one action that gives it a team chat, a Start of the version that is live; `off` says this server has none. */
export function TeamChatAccess({ workspaceId, view, compact = false }: { workspaceId: string; view: LiveView; compact?: boolean }) {
  const t = useText();
  const teamOn = useAuth().team;   // with team invites on, the team chat is the owner's and their team's, not theirs alone
  const cache = useQueryClient();
  const revision = useApiAuthRevision();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function restart() {
    setBusy(true); setError('');
    try { cache.setQueryData(['golive', revision, workspaceId], await startLive(workspaceId, view.allowed_origins)); }
    catch (reason) {
      setError(liveErrorLine(reason, t('live.error')));
      void cache.invalidateQueries({ queryKey: ['golive', revision, workspaceId] });
    } finally { setBusy(false); }
  }
  if (view.team_chat === 'restart_needed') return <div className="live-access" data-access="team-restart">
    <p>{t('live.team.restart')}</p>
    <div className="spec-review-actions"><Button variant="secondary" disabled={busy} aria-busy={busy || undefined} onClick={() => void restart()}>
      {t('live.team.restartButton')}</Button></div>
    {error && <p role="alert" dir="auto" className="bidi-auto">{error}</p>}
  </div>;
  if (view.team_chat !== 'ready') return view.team_chat === 'off' ? <p className="live-access-note">{t('live.team.off')}</p> : null;
  const path = teamChatPath(workspaceId);
  if (compact) return <Link to={path} className="talk-card-link"><MessageSquare aria-hidden="true" strokeWidth={1.75} />{t('live.talk')}</Link>;
  return <div className="live-access" data-access="team">
    <p>{t(teamOn ? 'live.team.whoTeam' : 'live.team.who')}</p>
    {/* a team chat takes its members' documents, always (hosts/widget_uploads.py TEAM_UPLOADS): said, never a choice */}
    {view.uploads === 'signed_in' && <p>{t('live.uploads.team')}</p>}
    <div className="spec-review-actions">
      <Link to={path} className="ui-button ui-button--secondary"><MessageSquare aria-hidden="true" strokeWidth={1.75} />{t('live.talk')}</Link></div>
  </div>;
}

/** the client's own switch of the public link (the chat page and the website chat box). A customer agent's Go live turns it on
 * when the Go live card showed the public link notice (the click is the consent); otherwise it is off. Turning it on here is a clear
 * click behind a confirmation that says plainly what it means: anyone with the link can use the agent without signing in, and their
 * chats spend the client's budget. Turning it off is one click. The host records who and when. */
export function PublicLinkSwitch({ workspaceId, view, compact = false }: { workspaceId: string; view: LiveView; compact?: boolean }) {
  const t = useText();
  const cache = useQueryClient();
  const revision = useApiAuthRevision();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (view.public_chat !== 'ready' || !view.public_link) return null;
  async function turn(on: boolean) {
    try {
      cache.setQueryData(['golive', revision, workspaceId], await setPublicLink(workspaceId, on));
    } catch (reason) {
      void cache.invalidateQueries({ queryKey: ['golive', revision, workspaceId] });
      const line = liveErrorLine(reason, t('live.error'));
      if (!line) { setAsking(false); return; }   // the payment dialog answers it; the switch stays as it was
      throw new Error(line);
    }
  }
  async function off() {
    setBusy(true); setError('');
    try { await turn(false); } catch (reason) { setError(reason instanceof Error ? reason.message : t('live.error')); } finally { setBusy(false); }
  }
  const dialog = <ConfirmDialog open={asking} title={t('live.public.confirmTitle')} description={t('live.public.confirmBody')}
    confirmLabel={t('live.public.turnOn')} onClose={() => setAsking(false)} onConfirm={() => turn(true)} />;
  if (view.public_link === 'off') {
    if (compact) return <><Button variant="secondary" onClick={() => setAsking(true)}><Globe aria-hidden="true" strokeWidth={1.75} />{t('live.public.turnOnShort')}</Button>{dialog}</>;
    return <div className="live-access" id="public-link" data-access="public-off">
      <p>{t('live.public.offNote')}</p>
      <div className="spec-review-actions"><Button variant="primary" onClick={() => setAsking(true)}><Globe aria-hidden="true" strokeWidth={1.75} />{t('live.public.turnOnShort')}</Button></div>
      {dialog}
    </div>;
  }
  // the Go live card's line: the link and Copy are beside it; this is the one-click way to turn it off again
  if (compact) return <>
    <Button variant="quiet" disabled={busy} aria-busy={busy || undefined} onClick={() => void off()}>{t('live.public.turnOff')}</Button>
    {error && <span role="alert" dir="auto" className="bidi-auto">{error}</span>}</>;
  return <div className="live-access" id="public-link" data-access="public-on">
    <p>{t('live.public.onNote')}</p>
    <div className="spec-review-actions"><Button variant="quiet" disabled={busy} aria-busy={busy || undefined} onClick={() => void off()}>{t('live.public.turnOff')}</Button></div>
    {error && <p role="alert" dir="auto" className="bidi-auto">{error}</p>}
  </div>;
}
