import { expect, test } from '@playwright/test';
import { journeyHost } from './journey-fixtures';

/** A pending invitation says what the person is invited as, for both roles: "Invited as builder" and "Invited as member". */
const person = (id: string, email: string, role: 'builder' | 'member') => ({ id, email, name: null, state: 'pending', invited_at: '2026-12-10T10:00:00Z',
  accepted_at: null, expires_at: '2026-12-20T10:00:00Z', role });

for (const [language, builder, member] of [
  ['en', 'Invited as builder', 'Invited as member'],
  ['fa', 'دعوت‌شده به‌عنوان سازنده', 'دعوت‌شده به‌عنوان عضو'],
] as const) {
  test(`the People list words a pending member invitation like a builder one: ${language}`, async ({ page }) => {
    await journeyHost(page, 'quiet');
    await page.addInitScript(value => { localStorage.setItem('agentogami_studio_language', value); localStorage.removeItem('agentogami_token'); }, language);
    await page.route(url => url.pathname === '/api/auth/session', route => route.fulfill({ json: { google: true, signed_in: true,
      email: 'pat@example.com', name: 'Pat', team: true, role: 'owner', team_owner_email: null, operator: false } }));
    await page.route(url => url.pathname === '/api/account/invitations', route => route.fulfill({ json: { invitations: [] } }));
    await page.route(url => url.pathname === '/api/account/team', route => route.fulfill({ json: { role: 'owner', can_invite: true,
      limits: { people: 10, invites_per_day: 20 }, roles: ['builder', 'member'],
      people: [person('p1', 'bea@example.com', 'builder'), person('p2', 'leo@example.com', 'member')] } }));
    await page.goto('/settings/team');
    const row = (email: string) => page.getByRole('listitem').filter({ hasText: email });
    await expect(row('bea@example.com').getByText(builder)).toBeVisible({ timeout: 15_000 });
    await expect(row('leo@example.com').getByText(member)).toBeVisible();
  });
}
