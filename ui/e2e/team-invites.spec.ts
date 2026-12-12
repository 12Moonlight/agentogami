import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';

//  slice 5: the owner's Team page, the Join banner and dialog, the member's shell and Leave team, on the real host with two people
// signed in through the host's own Google routes (tests_e2e/test_team_invites_browser.py). Pictures in English and Persian, desktop and
// 390 px, with no sideways scroll on a phone.
const people = JSON.parse(process.env.TEAM_PEOPLE!) as Record<string, { name: string; value: string }[]>;
const shots = process.env.TEAM_SHOTS!;
const agent = process.env.TEAM_AGENT_ID ?? '';
const PAT = 'pat@example.com';
const LEO = 'leo@example.com';

async function as(browser: Browser, email: string, { language = 'en', width = 1440, theme = 'dark' } = {}): Promise<BrowserContext> {
  const context = await browser.newContext({ viewport: { width, height: width < 600 ? 844 : 900 } });
  await context.addCookies(people[email].map(cookie => ({ ...cookie, domain: '127.0.0.1', path: '/', httpOnly: true, sameSite: 'Strict' as const })));
  await context.addInitScript(([language, theme]) => {
    localStorage.setItem('agentogami_studio_language', language); localStorage.setItem('agentogami_theme', theme);
  }, [language, theme]);
  return context;
}

/** The screen at `path` for `email` in English on a desktop (dark and light), then English and Persian at 390 px (no sideways scroll). */
async function pictures(browser: Browser, email: string, path: string, name: string, ready: (page: Page) => Promise<void>) {
  for (const [language, width, theme] of [['en', 1440, 'dark'], ['en', 1440, 'light'], ['en', 390, 'dark'], ['fa', 390, 'dark']] as const) {
    const context = await as(browser, email, { language, width, theme });
    const page = await context.newPage();
    await page.goto(path);
    await ready(page);
    if (width < 600) expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: `${shots}/${name}-${language}-${width}${theme === 'light' ? '-light' : ''}.png`, fullPage: true });
    await context.close();
  }
}

test('an owner invites a colleague, who joins by a click, sees the team agents, and leaves', async ({ browser }) => {
  const owner = await (await as(browser, PAT)).newPage();
  await owner.goto('/settings/team');
  await expect(owner.getByRole('heading', { name: 'Team', level: 1 })).toBeVisible();
  await expect(owner.getByText('They sign in with Google using this address. Their chats use your credits. You can read their team chats.')).toBeVisible();
  await owner.getByLabel("Colleague's email").fill(LEO);
  await owner.getByRole('button', { name: 'Invite', exact: true }).click();
  await expect(owner.getByText(`Invitation saved for ${LEO}`, { exact: false })).toBeVisible();
  await owner.getByLabel("Colleague's email").fill('zoe@example.com');
  await owner.getByRole('button', { name: 'Invite', exact: true }).click();
  const people = owner.getByRole('list');
  await expect(people.getByText('zoe@example.com')).toBeVisible();
  await expect(people.getByText('Invited as member')).toHaveCount(2);
  await expect(owner.getByText('2 of 10')).toBeVisible();
  // the owner's own address is refused with the host's sentence
  await owner.getByLabel("Colleague's email").fill(PAT);
  await owner.getByRole('button', { name: 'Invite', exact: true }).click();
  await expect(owner.getByRole('alert')).toHaveText('That is your own address.');
  await owner.getByLabel("Colleague's email").fill('');
  await pictures(browser, PAT, '/settings/team', '01-owner-team', async page => {
    await expect(page.getByText('zoe@example.com')).toBeVisible();
  });

  const colleague = await (await as(browser, LEO)).newPage();
  await colleague.goto('/');
  const banner = colleague.getByRole('region', { name: 'Team' });
  await expect(banner.getByText(`${PAT} invited you to their team.`)).toBeVisible();
  await pictures(browser, LEO, '/', '02-join-banner', async page => {
    await expect(page.getByRole('button', { name: /See invitation|دیدن دعوت/ })).toBeVisible();
  });
  await banner.getByRole('button', { name: 'See invitation' }).click();
  const dialog = colleague.getByRole('dialog', { name: `Join ${PAT}'s team?` });
  await expect(dialog.getByText('The team\'s owner can read your team chats.')).toBeVisible();
  await expect(dialog.getByText('To join, first stop your own live agents and pause your own tasks and schedules', { exact: false })).toBeVisible();
  await colleague.screenshot({ path: `${shots}/03-join-dialog-en-1440.png` });
  await dialog.getByRole('button', { name: 'Join team' }).click();

  await expect(colleague.getByRole('heading', { name: 'Your team', level: 1 })).toBeVisible();
  await expect(colleague.getByText(`${PAT} added you to their team.`, { exact: false })).toBeVisible();
  await expect(colleague.getByRole('navigation', { name: 'Main navigation' })).toHaveCount(0);
  if (agent) {
    const open = colleague.getByRole('link', { name: 'Talk to New agent' });
    await expect(open).toHaveAttribute('href', `/workspaces/${agent}/chat`);
  }
  await pictures(browser, LEO, '/', '04-member-home', async page => {
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(/Your team|تیم شما/);
  });
  // any other address is the member's home too: the owner's pages are not theirs
  await colleague.goto('/settings/models');
  await expect(colleague.getByRole('heading', { name: 'Your team', level: 1 })).toBeVisible();

  await colleague.getByRole('button', { name: 'Leave team' }).click();
  await colleague.getByRole('dialog', { name: 'Leave this team?' }).getByRole('button', { name: 'Leave team' }).click();
  await expect(colleague.getByRole('navigation', { name: 'Main navigation' })).toBeVisible();
  await expect(colleague.getByRole('heading', { name: 'Your team', level: 1 })).toHaveCount(0);

  await owner.reload();
  await expect(owner.getByText(LEO)).toHaveCount(0);
  await owner.getByRole('button', { name: 'Cancel invitation' }).click();
  await owner.getByRole('dialog', { name: 'Cancel the invitation for zoe@example.com?' }).getByRole('button', { name: 'Cancel invitation' }).click();
  await expect(owner.getByText('Invitation for zoe@example.com cancelled')).toBeVisible();
  await expect(owner.getByRole('heading', { name: 'No one invited yet' })).toBeVisible();
});

test("an account the host's team rule refuses sees the rule's own sentence and, for a payment code, an Upgrade that opens the payment dialog", async ({ browser }) => {
  // The rule (hosts/team_join.py) is a host plugin's; this host has none, so the owner's view is answered with a refusal laid over it.
  const SENTENCE = 'This account cannot add people yet. Upgrade to invite them.';
  for (const [code, upgrade] of [['plan_required', true], ['seats_full', false]] as const) {
    const owner = await (await as(browser, PAT)).newPage();
    await owner.route('**/api/account/team', async route => {
      const real = await (await route.fetch()).json();
      await route.fulfill({ json: { ...real, can_invite: false, invite_refused: { code, message: SENTENCE } } });
    });
    await owner.goto('/settings/team');
    await expect(owner.getByText(SENTENCE)).toBeVisible();
    await expect(owner.getByLabel("Colleague's email")).toHaveCount(0);
    await expect(owner.getByText('This account cannot invite people right now.')).toHaveCount(0);
    const button = owner.getByRole('button', { name: 'Upgrade' });
    await expect(button).toHaveCount(upgrade ? 1 : 0);
    if (upgrade) {
      const heard = owner.evaluate(() => new Promise<string>(resolve => window.addEventListener('agentogami:payment-needed',
        event => resolve((event as CustomEvent<{ code: string }>).detail.code), { once: true })));
      await button.click();
      expect(await heard).toBe('plan_required');
      await owner.screenshot({ path: `${shots}/06-team-refused-en-1440.png` });
    }
    await owner.context().close();
  }
});
