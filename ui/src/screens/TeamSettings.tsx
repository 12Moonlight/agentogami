import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Info, Lock, UserPlus, Users } from 'lucide-react';
import { announceIdentityChanged, ApiFixError } from '../api/client';
import { paymentNeededCodes, paymentNeededEvent, type PaymentNeeded, type PaymentNeededCode } from '../api/paymentNeeded';
import { newRequestId, teamClient, type BuilderTeam, type InviteRole, type OwnerTeam, type TeamPerson } from '../api/teamClient';
import { useAuth } from '../hooks/useAuth';
import { SignInNeeded } from '../components/SignInNeeded';
import { GoogleSignInButton } from '../components/GoogleSignIn';
import { Badge, Button, Card, ConfirmDialog, EmptyState, ErrorState, Field, Loader, SegmentedControl, Toast } from '../components/ui/primitives';
import { useLanguage, useText, type MessageKey } from '../i18n';
import './Team.css';

/** Settings › Team (`/settings/team`). The owner's page: the people invited into this account with their role (builder: works
 * with the account's agents; member: talks to its team agents), an invite by email with a role, a role change, and Remove or Cancel
 * with a confirmation that says what a removed builder may still hold. A builder's page: the owner, a read-only list of the team,
 * and Leave team. The host decides every rule (the cap, the day limit, who cannot be invited, which roles this account can give); its
 * plain sentence is shown as it is. */
export function TeamSettings() {
  const t = useText();
  const auth = useAuth();
  const team = useQuery({ queryKey: ['team'], queryFn: ({ signal }) => teamClient.team(signal), enabled: auth.loaded && auth.team && auth.bySession,
    retry: false });
  let body: React.ReactNode;
  if (!auth.loaded || (team.isLoading && auth.team && auth.bySession)) body = <Loader label={t('team.loading')} />;
  // a server with no sign-in cannot tell people apart, and a team is people signed in as themselves: that is the reason, not "no teams"
  else if (!auth.team && !auth.google) body = <EmptyState icon={Users} title={t('team.noSignin.title')} description={t('team.noSignin.body')} />;
  else if (!auth.team) body = <EmptyState icon={Users} title={t('team.off.title')} description={t('team.off.body')} />;
  // signed in, but with a token: a team is people signed in with Google as themselves, so that is the next step (not "expired")
  else if (!auth.bySession && auth.signedIn && auth.google) body = <EmptyState icon={Users} title={t('team.google.title')} description={t('team.google.body')}>
    <div className="auth-choices"><GoogleSignInButton /></div></EmptyState>;
  else if (!auth.bySession) body = <SignInNeeded title={t('team.signin.title')} signedOut={t('team.signin.body')} icon={Users} withSignIn />;
  else if (team.data?.role === 'builder') body = <BuilderPage team={team.data} />;
  else if (team.isError || !team.data || team.data.role !== 'owner') body = <ErrorState title={t('team.error.title')} description={t('team.error.body')}>
    <Button onClick={() => void team.refetch()}>{t('team.retry')}</Button></ErrorState>;
  else body = <OwnerPage team={team.data} />;
  return <div className="team-route"><div className="team-page">
    <header><h1>{t('team.title')}</h1><p>{t(auth.builder ? 'team.builder.intro' : 'team.intro')}</p></header>{body}</div></div>;
}

const roleLabel: Record<InviteRole, MessageKey> = { builder: 'team.role.builder', member: 'team.role.member' };
const roleHint: Record<InviteRole, MessageKey> = { builder: 'team.role.builder.hint', member: 'team.role.member.hint' };

/** A person's badge: their role once they joined, "Invited" before. */
function PersonBadge({ person }: { person: TeamPerson }) {
  const t = useText();
  return person.state === 'member'
    ? <Badge tone="brand">{t(roleLabel[person.role ?? 'member'])}</Badge>
    : <Badge tone="neutral">{t(person.role === 'builder' ? 'team.state.pendingBuilder' : 'team.state.pendingMember')}</Badge>;
}

/** A refusal code the payment dialog handles (api/paymentNeeded.ts): the note then offers its way out, as a 402 would. */
const paymentCode = (code: string | undefined): PaymentNeededCode | null =>
  code && (paymentNeededCodes as readonly string[]).includes(code) ? code as PaymentNeededCode : null;

function OwnerPage({ team }: { team: OwnerTeam }) {
  const t = useText();
  const { language } = useLanguage();
  const client = useQueryClient();
  const auth = useAuth();
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');
  const [leaving, setLeaving] = useState<TeamPerson | null>(null);
  const [changing, setChanging] = useState<TeamPerson | null>(null);
  const roles = team.roles ?? ['member'];
  const [role, setRole] = useState<InviteRole>('member');
  const requestId = useRef('');
  const upgrade = paymentCode(team.invite_refused?.code);
  const full = team.people.length >= team.limits.people;
  const date = (value: string | null) => value ? new Date(value).toLocaleDateString(language) : '';

  async function invite(event: React.FormEvent) {
    event.preventDefault();
    if (busy || !email.trim()) return;
    requestId.current ||= newRequestId();   // one id per submit, kept on a retry of the same address
    setBusy(true); setError('');
    try {
      const made = await teamClient.invite(email.trim(), requestId.current, roles.includes(role) ? role : 'member');
      requestId.current = ''; setEmail('');
      setToast(t('team.invite.done', { email: made.email }));
      await client.invalidateQueries({ queryKey: ['team'] });
    } catch (failure) {
      setError(failure instanceof ApiFixError ? failure.message : t('team.error.body'));
    } finally { setBusy(false); }
  }

  return <>
    <Card className="team-invite" aria-labelledby="team-invite-title">
      <h2 id="team-invite-title">{t('team.invite.title')}</h2>
      {!team.can_invite ? <div className="team-refused">
          <p className="team-note"><Info aria-hidden="true" strokeWidth={1.75} />{team.invite_refused?.message || t('team.invite.planNeeded')}</p>
          {upgrade && <Button variant="primary" onClick={() => window.dispatchEvent(new CustomEvent<PaymentNeeded>(paymentNeededEvent, { detail: { code: upgrade } }))}>
            {t('team.invite.upgrade')}</Button>}
        </div>
        : <form className="team-invite-form" onSubmit={event => void invite(event)}>
          <Field label={t('team.invite.label')}>{id => <input id={id} type="email" dir="ltr" autoComplete="off" inputMode="email"
            value={email} disabled={busy || full} onChange={event => { setEmail(event.target.value); requestId.current = ''; }} />}</Field>
          {roles.length > 1 && <SegmentedControl<InviteRole> label={t('team.role.label')} value={role} disabled={busy || full}
            options={roles.map(value => ({ value, label: t(roleLabel[value]) }))} onChange={next => { setRole(next); requestId.current = ''; }} />}
          <Button type="submit" variant="primary" disabled={busy || full || !email.trim()} aria-busy={busy || undefined}>
            <UserPlus aria-hidden="true" strokeWidth={1.75} />{t('team.invite.button')}</Button>
        </form>}
      {team.can_invite && roles.length > 1 && <p className="team-note"><Info aria-hidden="true" strokeWidth={1.75} />{t(roleHint[role])}</p>}
      <p className="team-note"><Info aria-hidden="true" strokeWidth={1.75} />{t('team.invite.note')}</p>
      {error && <p role="alert" className="team-error">{error}</p>}
    </Card>
    <section className="team-section" aria-labelledby="team-people-title">
      <div className="team-section-head"><h2 id="team-people-title">{t('team.people.title')}</h2>
        <span className="team-count nums">{t('team.people.count', { count: team.people.length, limit: team.limits.people })}</span></div>
      <ul className="team-people">
        <li className="team-person"><div className="team-person-who"><strong dir="ltr">{auth.email}</strong><span>{t('team.people.owner')}</span></div></li>
        {team.people.map(person => <li key={person.id} className="team-person">
          <div className="team-person-who">
            <strong dir="ltr">{person.email}</strong>
            {person.name && <span>{person.name}</span>}
            {person.state === 'pending' && person.expires_at && <span>{t('team.state.expires', { date: date(person.expires_at) })}</span>}
          </div>
          <PersonBadge person={person} />
          {(roles.includes('builder') || person.role === 'builder') && <Button variant="quiet" onClick={() => setChanging(person)}>
            {t(person.role === 'builder' ? 'team.role.makeMember' : 'team.role.makeBuilder')}</Button>}
          <Button variant="quiet" onClick={() => setLeaving(person)}>{t(person.state === 'member' ? 'team.remove' : 'team.cancel')}</Button>
        </li>)}
      </ul>
      {team.people.length === 0 && <EmptyState icon={Users} title={t('team.empty.title')} description={t('team.empty.body')} />}
    </section>
    <ConfirmDialog open={leaving !== null} confirmVariant="danger"
      title={leaving ? t(leaving.state === 'member' ? 'team.remove.title' : 'team.cancel.title', { email: leaving.email }) : ''}
      description={leaving ? t(leaving.state !== 'member' ? 'team.cancel.body' : leaving.role === 'builder' ? 'team.remove.bodyBuilder' : 'team.remove.body') : ''}
      confirmLabel={leaving ? t(leaving.state === 'member' ? 'team.remove' : 'team.cancel') : undefined}
      onClose={() => setLeaving(null)}
      onConfirm={async () => {
        if (!leaving) return;
        await teamClient.remove(leaving.id);
        setToast(t(leaving.state === 'member' ? 'team.removed' : 'team.cancelled', { email: leaving.email }));
        await client.invalidateQueries({ queryKey: ['team'] });
      }} />
    <ConfirmDialog open={changing !== null} confirmVariant={changing?.role === 'builder' ? 'danger' : 'primary'}
      title={changing ? t(changing.role === 'builder' ? 'team.role.toMember.title' : 'team.role.toBuilder.title', { email: changing.email }) : ''}
      description={changing ? t(changing.role === 'builder' ? 'team.role.toMember.body' : 'team.role.toBuilder.body') : ''}
      confirmLabel={changing ? t(changing.role === 'builder' ? 'team.role.makeMember' : 'team.role.makeBuilder') : undefined}
      onClose={() => setChanging(null)}
      onConfirm={async () => {
        if (!changing) return;
        const made = await teamClient.setRole(changing.id, changing.role === 'builder' ? 'member' : 'builder', newRequestId());
        setToast(t('team.role.changed', { email: made.email, role: t(roleLabel[made.role ?? 'member']) }));
        await client.invalidateQueries({ queryKey: ['team'] });
      }} />
    {toast && <Toast message={toast} onDismiss={() => setToast('')} />}
  </>;
}

/** A builder's Team page: who owns the account, the team (read only) and Leave team. */
function BuilderPage({ team }: { team: BuilderTeam }) {
  const t = useText();
  const [leaving, setLeaving] = useState(false);
  return <>
    <Card className="team-invite">
      <p>{team.owner_email ? t('team.builder.owner', { owner: team.owner_email }) : t('team.builder.ownerNoEmail')}</p>
      <p className="team-note"><Lock aria-hidden="true" strokeWidth={1.75} />{t('team.builder.limits')}</p>
      <div className="team-actions"><Button onClick={() => setLeaving(true)}>{t('member.leave')}</Button></div>
    </Card>
    <section className="team-section" aria-labelledby="team-people-title">
      <h2 id="team-people-title">{t('team.people.title')}</h2>
      <ul className="team-people">
        {team.owner_email && <li className="team-person"><div className="team-person-who"><strong dir="ltr">{team.owner_email}</strong>
          <span>{t('team.people.theOwner')}</span></div></li>}
        {team.people.map(person => <li key={person.id} className="team-person">
          <div className="team-person-who"><strong dir="ltr">{person.email}</strong>
            {person.id === team.you?.id && <span>{t('team.people.you')}</span>}</div>
          <PersonBadge person={person} />
        </li>)}
      </ul>
    </section>
    <ConfirmDialog open={leaving} confirmVariant="danger" title={t('member.leave.title')} description={t('team.builder.leave.body')}
      confirmLabel={t('member.leave')} onClose={() => setLeaving(false)}
      onConfirm={async () => { await teamClient.leave(); announceIdentityChanged(); }} />
  </>;
}
