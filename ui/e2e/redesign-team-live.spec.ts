import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { journeyHost, liveView, moveTo, teamDoor, TEAM_VISITOR as VISITOR, WS, HASH, type JourneyState, type Step } from './journey-fixtures';

/**  (proof round 1, bug 1): a live team agent has a team chat in Studio, linked from the Go live card and the strip ("Talk to your
 * agent"); a customer agent's public link is off until the client turns it on, behind a confirmation that says anyone with the link can
 * use it without signing in. The host is answered at the network edge; the team door's own checks are the host's tests
 * (tests/hosts/test_team_chat_platform.py). */
const design = `/workspaces/${WS}/agent/design`;
const goLive = (page: Page) => page.getByRole('region', { name: 'Go live' });
const strip = (page: Page) => page.getByRole('region', { name: 'Where things stand' });

const serving = (over: Record<string, unknown>) => liveView({ status: 'live', version: { name: 'Client call notes', version: 'v1', spec_hash: HASH },
  can_stop: true, ...over });
const team = serving({ audience: 'internal', public_chat: 'internal', team_chat: 'ready', public_key: 'gl0123456789abcdef012345' });
const publicOff = serving({ audience: 'customer', public_chat: 'ready', public_link: 'off', public_key: 'gl0123456789abcdef012345' });

async function open(page: Page, state: JourneyState, step: Step, live: Record<string, unknown>) {
  moveTo(state, step);
  state.live = live;
  await page.goto(design);
  await expect(page.getByText('Help my customers with return questions from my shop website.')).toBeVisible({ timeout: 15_000 });
}

test('a team member opens the live team agent from the Go live card and talks to it in the team chat', async ({ page }) => {
  const state = await journeyHost(page, 'live');
  const seen = await teamDoor(page);
  await open(page, state, 'live', team);
  const card = goLive(page);
  await expect(card).toContainText('Version 1 is live');
  await expect(card.getByRole('link', { name: 'Open the chat page' })).toHaveCount(0);
  await expect(strip(page).getByRole('link', { name: 'Talk to your agent' })).toHaveAttribute('href', `/workspaces/${WS}/chat`);
  await card.getByRole('link', { name: 'Talk to your agent' }).click();
  await expect(page).toHaveURL(new RegExp(`/workspaces/${WS}/chat$`));
  await expect(page.getByText('Only you can open this chat, while signed in to your account')).toBeVisible();
  const box = page.getByLabel('Your message');
  await box.fill('What are the action items from today\'s call?');
  await box.press('Enter');
  await expect(page.getByText('Three action items: send the quote, book the demo, share the notes.')).toBeVisible();
  const message = seen.find(call => call.path === '/messages')!;
  expect(message.headers['x-agentogami-visitor-token']).toBe(`Bearer ${VISITOR}`);
  expect(message.headers.authorization).toBe('Bearer journey-token');   // the person's Studio sign-in; the visitor token rides beside it
  expect(state.posts.filter(post => post.path.includes('/designer/'))).toEqual([]);
});

test('a message that failed because the owner\'s own key is missing tells the owner so, with the way to Models & Providers', async ({ page }) => {
  const state = await journeyHost(page, 'live');
  await teamDoor(page, { state: 'failed', answer: '', citations: [], failure: 'byok_key_unavailable' });
  moveTo(state, 'live');
  state.live = team;
  await page.goto(`/workspaces/${WS}/chat`);
  const box = page.getByLabel('Your message');
  await box.fill('What are the action items from today\'s call?');
  await box.press('Enter');
  const log = page.getByRole('log');
  await expect(log).toContainText('This agent runs on your own AI provider key, which is missing or no longer works.');
  await expect(log).not.toContainText('That did not work');
  await expect(log.getByRole('link', { name: 'Open Models & Providers' })).toHaveAttribute('href', '/settings/models');
});

test('a public agent that just went live has its public link off; the client turns it on after reading what that means', async ({ page }) => {
  const state = await journeyHost(page, 'live');
  await page.route(url => url.pathname.endsWith('/designer/live/public-link'), route => {
    state.posts.push({ path: new URL(route.request().url()).pathname, body: route.request().postDataJSON() });
    state.live = { ...publicOff, public_link: 'on', chat_url: 'https://app.example.test/agents/returns-abc234/chat' };
    return route.fulfill({ json: state.live });
  });
  await open(page, state, 'live', publicOff);
  const card = goLive(page);
  await expect(card.getByRole('link', { name: 'Open the chat page' })).toHaveCount(0);
  await expect(strip(page).getByRole('link', { name: 'Turn on the public link' })).toBeVisible();
  await card.getByRole('button', { name: 'Turn on the public link' }).click();
  const dialog = page.getByRole('dialog', { name: 'Turn on the public link?' });
  await expect(dialog).toContainText('can use your agent without signing in');
  await expect(dialog).toContainText('spend your budget');
  expect(state.posts.filter(post => post.path.endsWith('/public-link'))).toEqual([]);   // nothing until the person confirms
  await dialog.getByRole('button', { name: 'Turn it on' }).click();
  await expect(card.getByRole('link', { name: 'Open the chat page' })).toHaveAttribute('href', 'https://app.example.test/agents/returns-abc234/chat');
  expect(state.posts.filter(post => post.path.endsWith('/public-link')).map(post => post.body.on)).toEqual([true]);
});

const NOTICE = 'a'.repeat(64);
const publicOn = serving({ audience: 'customer', public_chat: 'ready', public_link: 'on', public_key: 'gl0123456789abcdef012345',
  chat_url: 'https://app.example.test/agents/returns-abc234/chat' });

test('a public agent\'s Go live says its link turns on, and the one click carries that consent; the link is shown with Copy and Turn off', async ({ page }) => {
  const state = await journeyHost(page, 'built');
  await page.route(url => url.pathname.endsWith('/designer/live/public-link'), route => {
    state.posts.push({ path: new URL(route.request().url()).pathname, body: route.request().postDataJSON() });
    state.live = { ...publicOn, public_link: 'off', chat_url: null };
    return route.fulfill({ json: state.live });
  });
  await open(page, state, 'built', liveView({ audience: 'customer', public_link_notice: NOTICE }));
  const card = goLive(page);
  await expect(card).toContainText('Both turn on when it goes live: anyone who has the link can use it without signing in');
  await card.getByRole('button', { name: 'Approve and go live' }).click();
  await expect.poll(() => state.posts.filter(post => post.path.endsWith('/designer/deliver')).map(post => post.body.public_link_notice)).toEqual([NOTICE]);
  expect(state.posts.filter(post => post.path.endsWith('/public-link'))).toEqual([]);   // no second request: the host turns it on from the click
  moveTo(state, 'live'); state.live = publicOn;
  await page.reload();
  await expect(card.getByRole('link', { name: 'Open the chat page' })).toHaveAttribute('href', 'https://app.example.test/agents/returns-abc234/chat', { timeout: 15_000 });
  await expect(card.getByRole('button', { name: 'Copy' })).toBeVisible();
  await card.getByRole('button', { name: 'Turn off the public link' }).click();
  await expect.poll(() => state.posts.filter(post => post.path.endsWith('/public-link')).map(post => post.body.on)).toEqual([false]);
  await expect(card.getByRole('link', { name: 'Open the chat page' })).toHaveCount(0);
  await expect(card.getByRole('button', { name: 'Turn on the public link' })).toBeVisible();
});

test('a host that offers no public link notice gets a Go live click without consent, and the card says the link stays off', async ({ page }) => {
  const state = await journeyHost(page, 'built');
  await open(page, state, 'built', liveView({ audience: 'customer' }));
  const card = goLive(page);
  await expect(card).toContainText('Both stay off until you turn on the public link');
  await card.getByRole('button', { name: 'Approve and go live' }).click();
  await expect.poll(() => state.posts.filter(post => post.path.endsWith('/designer/deliver')).length).toBe(1);
  expect(state.posts.find(post => post.path.endsWith('/designer/deliver'))!.body).not.toHaveProperty('public_link_notice');
});

for (const language of ['en', 'fa'] as const) {
  test(`a design the client approved with visitors' documents: the Go live card says visitors can attach them from the start, and where to change it (${language})`, async ({ page }) => {
    if (language === 'fa') await page.addInitScript(() => localStorage.setItem('agentogami_studio_language', 'fa'));
    const state = await journeyHost(page, 'built');
    await open(page, state, 'built', liveView({ audience: 'customer', public_link_notice: NOTICE, uploads_by_design: true }));
    const line = goLive(page).locator('[data-notice="visitor-documents"]');
    await expect(line).toHaveText(language === 'en'
      ? 'Visitors can attach documents (PDF, Word or text) from the start, as the design you approved says. You can change this under Documents from visitors on the Use your agent tab.'
      : 'بازدیدکنندگان از همان آغاز می‌توانند سند (PDF، Word یا متن) پیوست کنند، همان‌طور که طرحی که تأیید کردید می‌گوید. می‌توانید این را در «سندهای بازدیدکنندگان» در زبانهٔ «استفاده از دستیار» تغییر دهید.');
    await goLive(page).getByRole('button', { name: language === 'en' ? 'Approve and go live' : 'تأیید و فعال کردن' }).click();   // the one click; nothing about documents rides on it
    await expect.poll(() => state.posts.filter(post => post.path.endsWith('/designer/deliver')).length).toBe(1);
    expect(JSON.stringify(state.posts)).not.toContain('uploads');
  });
}

test('a design without visitors\' documents (or a client who chose) says nothing about them on the Go live card', async ({ page }) => {
  const state = await journeyHost(page, 'built');
  await open(page, state, 'built', liveView({ audience: 'customer', public_link_notice: NOTICE }));
  await expect(goLive(page)).toContainText('Both turn on when it goes live');
  await expect(goLive(page).locator('[data-notice="visitor-documents"]')).toHaveCount(0);
  await expect(goLive(page)).not.toContainText('attach documents');
});

test('review 3: a team agent served before its team chat offers the restart that gives it one, in Use your agent', async ({ page }) => {
  const state = await journeyHost(page, 'live');
  moveTo(state, 'live');
  state.live = { ...team, team_chat: 'restart_needed' };
  await page.goto(`/workspaces/${WS}/agent/use`);   // the team chat is on the Chat page card of Use your agent
  await expect(page.getByText('Restart this agent once to open its team chat.')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('link', { name: 'Talk to your agent' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Restart it now' }).click();
  await expect.poll(() => state.posts.map(post => post.path).filter(path => path.endsWith('/designer/live/start'))).toEqual([`/api/workspaces/${WS}/designer/live/start`]);
});

test('before going live, a team agent\'s card promises its team chat, never a public chat page or a website chat box', async ({ page }) => {
  const state = await journeyHost(page, 'built');
  await open(page, state, 'built', liveView({ audience: 'internal' }));
  const card = goLive(page);
  await expect(card).toContainText('A chat page in Studio that opens only while you are signed in to your account');
  await expect(card).not.toContainText('A chat page with its own link');
  await expect(card).not.toContainText('website');
});

test(' (proof round 2, bug 5): on a server without the platform gateway the card says so before going live, never promising a team chat', async ({ page }) => {
  const state = await journeyHost(page, 'built');
  await open(page, state, 'built', liveView({ audience: 'internal', team_chat: 'off' }));
  const card = goLive(page);
  await expect(card).toContainText('This server does not publish team chats yet. Ask your administrator.');
  await expect(card).not.toContainText('A chat page in Studio');
  await expect(card.getByRole('button', { name: /go live/i })).toBeVisible();
});

test('the team chat and the public link switch in both themes, on a phone and in Persian', async ({ page }) => {
  test.setTimeout(180_000);
  const dir = process.env.SHOT_DIR;
  if (!dir) test.skip();
  mkdirSync(dir!, { recursive: true });
  const state = await journeyHost(page, 'live');
  await teamDoor(page);
  for (const language of ['en', 'fa'] as const) for (const theme of ['dark', 'light'] as const) for (const [width, height] of [[1440, 900], [390, 844]] as const) {
    if (language === 'fa' && width === 390 && theme === 'light') continue;
    await page.addInitScript(([value, lang]) => { localStorage.setItem('agentogami_theme', value); localStorage.setItem('agentogami_studio_language', lang); }, [theme, language]);
    await page.emulateMedia({ colorScheme: theme });
    await page.setViewportSize({ width, height });
    const tag = `${width}-${theme}-${language}`;
    moveTo(state, 'live'); state.live = team;
    await page.goto(design);
    await page.waitForTimeout(1200);
    await page.screenshot({ path: join(dir!, `team-card-${tag}.png`) });
    await page.goto(`/workspaces/${WS}/chat`);
    await page.waitForTimeout(1200);
    await page.screenshot({ path: join(dir!, `team-chat-${tag}.png`) });
    moveTo(state, 'live'); state.live = publicOff;
    await page.goto(`/workspaces/${WS}/agent/use`);
    await page.waitForTimeout(1200);
    await page.screenshot({ path: join(dir!, `public-off-use-${tag}.png`), fullPage: true });
  }
});
