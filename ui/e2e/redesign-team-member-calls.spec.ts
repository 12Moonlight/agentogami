import { expect, test, type Page } from '@playwright/test';
import { journeyHost } from './journey-fixtures';

/** A team member's Studio is the "Your team" page on every address, and the host refuses a member every owner read (403 `member`). The
 * session answer decides who is a member, so until it arrives no page of the owner's may mount and read: a member's session fires no call
 * the host refuses for members, on any address, and logs no console error. An owner's and a builder's pages are unchanged. */
async function signedInAs(page: Page, role: 'owner' | 'builder' | 'member') {
  await journeyHost(page, 'quiet');
  await page.addInitScript(() => { localStorage.removeItem('agentogami_token'); });
  await page.route(url => url.pathname === '/api/auth/session', async route => {
    await new Promise(resolve => setTimeout(resolve, 400));   // the session answer comes after the first render, as on a real host
    await route.fulfill({ json: { google: true, signed_in: true, email: 'mia@example.com', name: 'Mia', team: true, role,
      team_owner_email: role === 'owner' ? null : 'pat@example.com', operator: false } });
  });
}

function watch(page: Page) {
  const asked: string[] = [];
  const errors: string[] = [];
  page.on('request', request => { const path = new URL(request.url()).pathname; if (path === '/api/home') asked.push(path); });
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  page.on('pageerror', error => errors.push(error.message));
  return { asked, errors };
}

for (const path of ['/usage', '/connect', '/agents', '/settings/billing']) {
  test(`a member opening ${path} asks for no owner read and logs no error`, async ({ page }) => {
    await signedInAs(page, 'member');
    const seen = watch(page);
    await page.goto(path);
    await expect(page.getByRole('heading', { name: 'Your team', level: 1 })).toBeVisible({ timeout: 15_000 });
    await page.waitForTimeout(1000);
    expect(seen.asked).toEqual([]);
    expect(seen.errors).toEqual([]);
  });
}

for (const [role, path] of [['owner', '/usage'], ['builder', '/connect']] as const) {
  test(`a${role === 'owner' ? 'n' : ''} ${role} still reads Home's list on ${path}`, async ({ page }) => {
    await signedInAs(page, role);
    const seen = watch(page);
    await page.goto(path);
    await expect(page.getByRole('navigation', { name: 'Main navigation' })).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => seen.asked.length).toBeGreaterThan(0);
  });
}
