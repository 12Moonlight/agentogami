import { expect, test, type Page } from '@playwright/test';
import { journeyHost } from './journey-fixtures';

/** Journey wording, team roles: a builder's 403 `owner_only` names its next step (ask the account's owner, by address when the session
 * knows it) in the person's language, whichever screen shows it; and a server without sign-in says why it has no teams. Who may do what
 * is the host's and is unchanged: the host still refuses, only the words change. */
const OWNER = 'pat@example.com';

async function builder(page: Page, language: 'en' | 'fa', owner: string | null = OWNER) {
  await journeyHost(page, 'quiet');
  await page.addInitScript(value => { localStorage.setItem('agentogami_studio_language', value); localStorage.removeItem('agentogami_token'); }, language);
  await page.route(url => url.pathname === '/api/auth/session', route => route.fulfill({ json: { google: true, signed_in: true,
    email: 'mia@example.com', name: 'Mia', team: true, role: 'builder', team_owner_email: owner, operator: false } }));
  await page.route(url => url.pathname === '/api/owner-only-probe', route => route.fulfill({ status: 403,
    json: { detail: "Only the account's owner can do this. Ask the account's owner to do it for you.", code: 'owner_only' } }));
}

/** What a refusal reads as on any screen: the message of the error Studio's one request helper throws. */
const refusal = (page: Page) => page.evaluate(() => import('/src/api/client.ts')
  .then(client => client.requestJson('/api/owner-only-probe').then(() => 'answered', (error: Error) => error.message)));

for (const language of ['en', 'fa'] as const) {
  test(`a builder's owner-only refusal names the owner to ask: ${language}`, async ({ page }) => {
    await builder(page, language);
    await page.goto('/');
    await expect(page.getByRole('navigation', { name: /Main navigation|ناوبری اصلی/ })).toBeVisible({ timeout: 15_000 });
    const text = await refusal(page);
    expect(text).toContain(OWNER);
    expect(text).toContain(language === 'fa' ? 'فقط مالک حساب' : "Only the account's owner can do this. Ask");
  });
}

test("without the owner's address the refusal still says to ask the account's owner", async ({ page }) => {
  await builder(page, 'en', null);
  await page.goto('/');
  await expect(page.getByRole('navigation', { name: 'Main navigation' })).toBeVisible({ timeout: 15_000 });
  expect(await refusal(page)).toBe("Only the account's owner can do this. Ask the account's owner to do it for you.");
});

for (const language of ['en', 'fa'] as const) {
  test(`a server without sign-in says teams need people to sign in, not that it has no teams: ${language}`, async ({ page }) => {
    await journeyHost(page, 'quiet');
    await page.addInitScript(value => { localStorage.setItem('agentogami_studio_language', value); }, language);
    await page.route(url => url.pathname === '/api/auth/session', route => route.fulfill({ json: { google: false, signed_in: false,
      email: null, name: null, team: false, role: null, team_owner_email: null, operator: false } }));
    await page.goto('/settings/team');
    await expect(page.getByText(language === 'fa' ? 'تیم‌ها به ورود افراد نیاز دارند' : 'Teams need people to sign in')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(language === 'fa' ? 'ورود با گوگل' : 'Google sign-in', { exact: false })).toBeVisible();
    await expect(page.getByText(/Teams are not available here|در اینجا تیم در دسترس نیست/)).toHaveCount(0);
  });
}

// Production free-plan pass: a person signed in with a token read "Your sign-in is missing or has expired" on the Team page. They are
// signed in; a team is people signed in with Google as themselves, so the page says that, with Continue with Google.
for (const language of ['en', 'fa'] as const) {
  test(`a token sign-in is told a team needs a Google sign-in, not that the sign-in expired: ${language}`, async ({ page }) => {
    await journeyHost(page, 'quiet');
    await page.addInitScript(value => { localStorage.setItem('agentogami_studio_language', value); localStorage.setItem('agentogami_token', 'akt-test'); }, language);
    await page.route(url => url.pathname === '/api/auth/session', route => route.fulfill({ json: { google: true, signed_in: false,
      email: null, name: null, team: true, role: null, team_owner_email: null, operator: false } }));
    await page.goto('/settings/team');
    await expect(page.getByRole('heading', { name: language === 'fa' ? 'تیم‌ها به ورود با گوگل نیاز دارند' : 'Teams need a Google sign-in' }))
      .toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('button', { name: /Continue with Google|ادامه با گوگل/ })).toBeVisible();
    await expect(page.getByText(/missing or has expired|منقضی/)).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Other ways|راه‌های دیگر/ })).toHaveCount(0);
  });
}

// Production free-plan pass: a Google session the host says is not the operator's opened /admin and Studio still asked for
// /api/admin/system (the Skills switch, read before the access check), answered 404. It asks nothing of the admin API, and the page
// says operator access is required (not that the area is unavailable). The host still refuses either way.
test('a non-operator on the operator area sends no admin request and is told operator access is required', async ({ page }) => {
  await journeyHost(page, 'quiet');
  await page.addInitScript(() => { localStorage.removeItem('agentogami_token'); });
  await page.route(url => url.pathname === '/api/auth/session', route => route.fulfill({ json: { google: true, signed_in: true,
    email: 'ann@example.com', name: 'Ann', team: false, role: null, team_owner_email: null, operator: false } }));
  const asked: string[] = [];
  page.on('request', request => { const path = new URL(request.url()).pathname; if (path.startsWith('/api/admin/')) asked.push(path); });
  await page.goto('/admin/overview');
  await expect(page.getByRole('heading', { name: 'Operator access required' })).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(500);
  expect(asked).toEqual([]);
});

// Joint pass: the owner's Team page listed the owner, a member and a builder under "People 2 of 10". The count is of the places the
// team's limit counts (members and open invitations, the owner not counted); the label says so. The limit rule is the host's, unchanged.
for (const language of ['en', 'fa'] as const) {
  test(`the Team page's count says it leaves out the owner: ${language}`, async ({ page }) => {
    await journeyHost(page, 'quiet');
    await page.addInitScript(value => { localStorage.setItem('agentogami_studio_language', value); localStorage.removeItem('agentogami_token'); }, language);
    await page.route(url => url.pathname === '/api/auth/session', route => route.fulfill({ json: { google: true, signed_in: true,
      email: OWNER, name: 'Pat', team: true, role: 'owner', team_owner_email: null, operator: false } }));
    const person = (id: string, email: string, role: 'member' | 'builder') => ({ id, email, name: null, state: 'member', invited_at: null,
      accepted_at: '2026-12-01T10:00:00Z', expires_at: null, role });
    await page.route(url => url.pathname === '/api/account/team', route => route.fulfill({ json: { role: 'owner', can_invite: true, invite_refused: null,
      limits: { people: 10, invites_per_day: 20 }, roles: ['member', 'builder'],
      people: [person('p1', 'mia@example.com', 'member'), person('p2', 'leo@example.com', 'builder')] } }));
    await page.route(url => url.pathname === '/api/account/invitations', route => route.fulfill({ json: { invitations: [] } }));
    await page.goto('/settings/team');
    await expect(page.locator('.team-person')).toHaveCount(3);
    await expect(page.locator('.team-count')).toHaveText(language === 'fa' ? '۲ از ۱۰ جا پر شده، بدون احتساب شما' : '2 of 10 places taken, not counting you');
  });
}

// Joint pass: a signed-out visitor on /admin read "Your operator access could not be checked" with "Check access again". Nobody is signed
// in, so there is nothing to check: the page asks them to sign in, as every other page does. The host still refuses either way.
test('a signed-out visitor on the operator area is asked to sign in, not told the access could not be checked', async ({ page }) => {
  await journeyHost(page, 'quiet');
  await page.addInitScript(() => { localStorage.removeItem('agentogami_token'); });
  await page.route(url => url.pathname === '/api/auth/session', route => route.fulfill({ json: { google: true, signed_in: false,
    email: null, name: null, team: false, role: null, team_owner_email: null, operator: false } }));
  const asked: string[] = [];
  page.on('request', request => { const path = new URL(request.url()).pathname; if (path.startsWith('/api/admin/')) asked.push(path); });
  await page.goto('/admin/overview');
  await expect(page.getByText('Sign in with an operator account to open this area.', { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('main').getByRole('button', { name: 'Continue with Google' }).first()).toBeVisible();
  await expect(page.getByText('Your operator access could not be checked.')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Check access again' })).toHaveCount(0);
  expect(asked).toEqual([]);
});
