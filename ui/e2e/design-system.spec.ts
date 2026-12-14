import { test, expect, type Page } from '@playwright/test';
import { visibleTextProblems } from '../src/components/ui/plain-words.mjs';
import { installDesignReads } from './api-fixtures';

/** The one theme control is the moon button in the top bar (quick win 2: the Account menu's Theme select is gone). */
async function setTheme(page: Page, theme: 'light' | 'dark') {
  if (await page.locator('html').getAttribute('data-theme') !== theme) await page.getByRole('button', { name: 'Switch light or dark mode' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
}

test('T05.23 markdown updates partial text safely and contains wide content on a phone', async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const remote: string[] = [];
  page.on('request', request => { if (new URL(request.url()).hostname === 'example.com') remote.push(request.url()); });
  await page.goto('/e2e/markdown.html');
  const message = page.getByRole('article', { name: 'Markdown message' });
  await expect(message).toHaveText('Start **hel');
  await page.getByLabel('Accumulated text').fill('Start **hello**\n\n```js\nconst wide = "' + 'x'.repeat(180) + '";');
  await expect(message.locator('strong')).toHaveText('hello');
  await expect(message.locator('pre code')).toContainText('const wide =');
  await page.getByLabel('Accumulated text').fill('Start **hello**\n\n```js\nconst wide = "' + 'x'.repeat(180)
    + '";\n```\n\n| Column | Value |\n|---|---|\n| long | ' + 'z'.repeat(180) + ' |\n\n'
    + '<script>window.markdownOwned = true</script> [click](javascript:alert(1))\n\n![track](https://example.com/track.png)\n\n[safe](https://example.com)');
  await expect(message.locator('table')).toBeVisible();
  await expect(message).toContainText('<script>window.markdownOwned = true</script> [click](javascript:alert(1))');
  await expect(message.getByRole('link')).toHaveCount(1);
  await expect(message.getByRole('link', { name: 'safe' })).toHaveAttribute('href', 'https://example.com');
  await expect(message.locator('script, img')).toHaveCount(0);
  expect(await page.evaluate(() => 'markdownOwned' in window)).toBe(false);
  for (const theme of ['light', 'dark']) {
    await page.locator('html').evaluate((element, value) => element.setAttribute('data-theme', value), theme);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), theme).toBe(true);
    await page.screenshot({ path: info.outputPath('markdown-phone-' + theme + '.png'), fullPage: true });
  }
  expect(remote).toEqual([]);
});

test('T05.23 markdown renders a native saved result without changing outcome', async ({ page }) => {
  await page.route('**/api/workspaces/test-workspace/status', route => route.fulfill({ json: { client_agent_id: 'test-agent' } }));
  await page.route('**/api/workspaces/test-workspace/agent/runs/test-run', route => route.fulfill({ json: {
    run_id: 'test-run', status: 'completed', output: '**Stored answer**', partial: null,
    limit_reason: null, pending_approvals: [], unresolved_operations: [],
  } }));
  await page.goto('/e2e/markdown.html?path=' + encodeURIComponent('/workspaces/test-workspace/try?run=test-run'));
  await expect(page.locator('strong').filter({ hasText: 'Stored answer' })).toBeVisible();
  await expect(page.getByText('Saved', { exact: true })).toBeVisible();
});

// The designer's saved conversation is the only Studio transcript left (the retired /v1 messages
// and operator transcript screens are gone), so the Markdown policy is proven on it.
async function savedDesignerReply(page: import('@playwright/test').Page, text: string) {
  await installDesignReads(page, 'test-workspace');
  await page.route('**/api/workspaces/*/brain/transcript', route => route.fulfill({ json: {
    session_id: 'brain:test-workspace', latest_run_id: null,
    messages: [{ role: 'assistant', parts: [{ kind: 'text', id: 'designer-part', text }] }],
  } }));
  await page.route('**/v1/**', route => route.fulfill({ json: { pending: [], workspaces: [] } }));
  await page.goto('/e2e/markdown.html?path=/workspaces/test-workspace/studio');
}

test('T05.23 markdown renders actual Studio designer reply', async ({ page }) => {
  await savedDesignerReply(page, '**Designer answer**');
  await expect(page.locator('strong').filter({ hasText: 'Designer answer' })).toBeVisible();
});

test('T05.23 markdown renders the saved designer conversation with the same plain HTML and denied-link policy', async ({ page }) => {
  await savedDesignerReply(page, '**Operator answer** <script>alert(1)</script> [click](javascript:alert(1))');
  await expect(page.locator('strong').filter({ hasText: 'Operator answer' })).toBeVisible();
  await expect(page.getByText(/<script>alert\(1\)<\/script> \[click\]\(javascript:alert\(1\)\)/)).toBeVisible();
  await expect(page.getByRole('link', { name: 'click', exact: true })).toHaveCount(0);
});

function principalAgents(authorization: string | undefined) {
  const name = authorization === 'Bearer owner-a' ? 'Private agent A'
    : authorization === 'Bearer owner-b' ? 'Private agent B' : undefined;
  return { agents: name ? [{ workspace_id: 'ws_' + (name.endsWith('A') ? 'a' : 'b').repeat(12), name,
    status: 'draft', version: null, spend: null }] : [] };
}
const homeRoute = (page: import('@playwright/test').Page, handler: (request: import('@playwright/test').Request) => Promise<unknown> | unknown) =>
  page.route('**/api/home', async route => route.fulfill({ json: await handler(route.request()) }));
const quiet = async (page: import('@playwright/test').Page) => {
  await page.route('**/api/inbox', route => route.fulfill({ json: { count: 0, approvals: [], questions: [] } }));
  await page.route('**/v1/**', route => route.fulfill({ json: { pending: [], workspaces: [], choices: [], current: '' } }));
};

async function replaceToken(page: import('@playwright/test').Page, token: string) {
  await page.getByRole('button', { name: 'User menu' }).click();
  // Quick win 2: the menu offers Sign in or Sign out, never both, so changing from one token to another is Sign out, then Sign in.
  const out = page.getByRole('button', { name: 'Sign out', exact: true });
  if (await out.count()) { await out.click(); await page.getByRole('button', { name: 'User menu' }).click(); }
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByLabel('Token', { exact: true }).fill(token);
  await page.getByRole('button', { name: 'Save token' }).click();
}

test('T05.23b auth replacement and sign out remove previous principal data while retaining theme', async ({ page }) => {
  await page.addInitScript(() => { localStorage.setItem('agentogami_token', 'owner-a'); localStorage.setItem('agentogami_theme', 'dark'); });
  await quiet(page);
  await homeRoute(page, request => principalAgents(request.headers().authorization));
  await page.goto('/');
  await expect(page.getByText('Private agent A', { exact: true })).toBeVisible();
  await replaceToken(page, 'owner-b');
  await expect(page.getByText('Private agent A', { exact: true })).not.toBeVisible();
  await expect(page.getByText('Private agent B', { exact: true })).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: 'Sign-in token saved' })).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.getByRole('button', { name: 'User menu' }).click();
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.getByText('Private agent B', { exact: true })).not.toBeVisible();
  await expect(page.getByText(/No agents yet/)).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: 'Signed out' })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('agentogami_theme'))).toBe('dark');
});

test('T05.23b late prior-principal response cannot refill the new auth session', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('agentogami_token', 'owner-a'));
  let releaseOld!: () => void;
  const oldGate = new Promise<void>(resolve => { releaseOld = resolve; });
  let sawOld!: () => void;
  const oldStarted = new Promise<void>(resolve => { sawOld = resolve; });
  await quiet(page);
  await homeRoute(page, async request => {
    if (request.headers().authorization === 'Bearer owner-a') { sawOld(); await oldGate; }
    return principalAgents(request.headers().authorization);
  });
  try {
    await page.goto('/');
    await oldStarted;
    // The disposed session may abort its read at once or let it finish; either way nothing may refill.
    const isOld = (request: import('@playwright/test').Request) => new URL(request.url()).pathname === '/api/home'
      && request.headers().authorization === 'Bearer owner-a';
    const oldEnded = Promise.race([page.waitForEvent('requestfinished', isOld), page.waitForEvent('requestfailed', isOld)]);
    await replaceToken(page, 'owner-b');
    await expect(page.getByText('Private agent B', { exact: true })).toBeVisible();
    releaseOld();
    await oldEnded;
    await expect(page.getByText('Private agent A', { exact: true })).not.toBeVisible();
    await expect(page.getByText('Private agent B', { exact: true })).toBeVisible();
  } finally { releaseOld(); }
});

test('T05.23a rendered danger hover retains text contrast in both themes', async ({ page }) => {
  await page.route('**/v1/**', route => route.fulfill({ json: { pending: [] } }));
  await page.goto('/e2e/design-system.html');
  for (const theme of ['light', 'dark']) {
    await setTheme(page, theme);
    const danger = page.getByRole('button', { name: 'Delete draft', exact: true });
    await danger.hover();
    const ratio = await danger.evaluate(async element => {
      getComputedStyle(element).backgroundColor;
      await Promise.all(element.getAnimations().map(animation => animation.finished));
      const style = getComputedStyle(element);
      // Design kit v2 tokens are OKLCH and the soft fills are translucent: read any CSS colour through a canvas pixel, and draw a
      // translucent fill over the first opaque background behind it, as the browser does.
      const pixel = (color: string) => { const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1;
        const context = canvas.getContext('2d')!; context.fillStyle = color; context.fillRect(0, 0, 1, 1);
        const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data; return [r, g, b, a / 255]; };
      const behind = (node: Element | null): number[] => {
        for (let current = node; current; current = current.parentElement) {
          const [r, g, b, a] = pixel(getComputedStyle(current).backgroundColor); if (a === 1) return [r, g, b];
        }
        return pixel(getComputedStyle(document.documentElement).backgroundColor).slice(0, 3);
      };
      const [fr, fg, fb, fa] = pixel(style.backgroundColor); const base = behind(element.parentElement);
      const background = [fr, fg, fb].map((value, index) => value * fa + base[index] * (1 - fa));
      function luminance(rgb: number[]) {
        const [r, g, b] = rgb.map(value => { const c = value / 255; return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4; });
        return .2126 * r + .7152 * g + .0722 * b;
      }
      const values = [luminance(pixel(style.color).slice(0, 3)), luminance(background)].sort((a, b) => b - a);
      return (values[0] + .05) / (values[1] + .05);
    });
    expect(ratio, theme + ' danger hover text contrast').toBeGreaterThanOrEqual(4.5);
  }
});

test('T05.23b primitives stay keyboard accessible without sideways scroll or reduced-motion animation', async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await page.route('**/v1/**', route => route.fulfill({ json: { pending: [] } }));
  await page.goto('/e2e/design-system.html?path=/agents/agent-private-123');
  const phone = page.getByRole('navigation', { name: 'Phone navigation' });
  await expect(phone).toBeVisible();
  expect(await phone.getByRole('link').count() + await phone.getByRole('button').count()).toBeLessThanOrEqual(5);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).not.toContainText('agent-private-123');
  expect(visibleTextProblems(await page.locator('body').innerText(), ['agent-private-123'])).toEqual([]);
  await page.getByRole('tab', { name: 'Overview' }).focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('tab', { name: 'Activity' })).toBeFocused();
  await expect(page.getByRole('tab', { name: 'Activity' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('status', { name: 'Getting activity' })).toBeVisible();
  expect(await page.getByRole('status', { name: 'Getting activity' }).locator('span').evaluateAll(nodes => nodes.every(node => getComputedStyle(node).animationName === 'none'))).toBe(true);
  const trigger = page.getByRole('button', { name: 'Confirm change', exact: true });
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: 'Apply this change?' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Confirm', exact: true })).toBeFocused();
  await page.keyboard.press('Tab');
  expect(await dialog.evaluate(element => element.contains(document.activeElement))).toBe(true);
  await page.keyboard.press('Shift+Tab');
  await expect(dialog.getByRole('button', { name: 'Confirm', exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).not.toBeVisible();
  await expect(trigger).toBeFocused();
  await trigger.click();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('status').filter({ hasText: 'Change applied' })).toBeVisible();
  await expect(dialog).not.toBeVisible();
  await expect(trigger).toBeFocused();
  await expect(page.getByText('Attempts: 1')).toBeVisible();
  await page.screenshot({ path: info.outputPath('phone-light.png'), fullPage: true });
  await setTheme(page, 'dark');
  await page.screenshot({ path: info.outputPath('phone-dark.png'), fullPage: true });
});

test('T05.23b confirmation errors remain visible and the shell inbox link uses the pending count', async ({ page }) => {
  await page.route('**/v1/**', route => route.fulfill({ json: { pending: [] } }));
  await page.route('**/api/inbox', route => route.fulfill({ json: { count: 1, approvals: [], questions: [] } }));
  await page.goto('/e2e/design-system.html');
  await page.getByLabel('Fail next confirmation').check();
  await page.getByRole('button', { name: 'Confirm change', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Apply this change?' });
  await dialog.getByRole('button', { name: 'Confirm', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('Please try again');
  await expect(page.getByText('Attempts: 1')).toBeVisible();
  await page.keyboard.press('Escape');
  const inbox = page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Inbox, 1 approvals and questions pending', exact: true });
  await expect(inbox).toHaveAttribute('href', '/inbox');
  expect(visibleTextProblems(await inbox.innerText())).toEqual([]);
  // REVIEW.md Phase A review 3: the Inbox count is a number, not a status: no mark, not the warning tone.
  const count = inbox.locator('.ui-badge');
  await expect(count).toHaveText('1');
  await expect(count).not.toHaveClass(/ui-badge--(?:warning|danger|success)/);
  expect(await count.evaluate(node => getComputedStyle(node, '::before').content)).toBe('none');
});

test('T05.23b sign in saves through existing auth seam and Escape restores focus', async ({ page }) => {
  await page.route('**/v1/**', route => route.fulfill({ json: { pending: [] } }));
  await page.goto('/e2e/design-system.html');
  const account = page.getByRole('button', { name: 'User menu' });
  await account.click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByLabel('Token', { exact: true })).toBeFocused();
  await page.getByLabel('Token', { exact: true }).fill('offline-test-token');
  await page.getByRole('button', { name: 'Save token' }).click();
  await expect(page.getByRole('dialog', { name: 'Sign in', exact: true })).not.toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('agentogami_token'))).toBe('offline-test-token');
  await expect(account).toBeFocused();
  await account.click();
  await page.getByRole('combobox', { name: 'Language' }).focus();
  await page.keyboard.press('Escape');
  await expect(account).toBeFocused();
  await expect(page.getByRole('combobox', { name: 'Language' })).not.toBeVisible();
});

test('T05.23b phone shell keeps navigation visible and theme follows preference', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await page.route('**/v1/**', route => route.fulfill({ json: {
    agents: [], workspaces: [], choices: [], current: '', pending: [], direct_agents: false,
  } }));
  await page.goto('/');
  await expect(page.getByRole('navigation', { name: 'Phone navigation' })).toBeVisible();
  // Studio defaults to crisp light paper (matching agentogami.com) until the person chooses; then their choice is kept.
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await setTheme(page, 'dark');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await setTheme(page, 'light');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  // "System" is no longer a menu choice (quick win 2), but a stored "system" still follows the preference.
  await page.evaluate(() => localStorage.setItem('agentogami_theme', 'system'));
  await page.reload();
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
});

// REVIEW.md Phase A: the foundation as a person meets it. Each case fails on the earlier tokens (14 px fields, a primary look on a
// disabled button, a placeholder-only field, a segmented choice drawn as a primary button, the placeholder brand).
const toRgb = (page: import('@playwright/test').Page, token: string) => page.evaluate(name => {
  const probe = document.createElement('i'); probe.style.color = `var(${name})`; document.body.append(probe);
  const value = getComputedStyle(probe).color; probe.remove(); return value;
}, token);

test('Phase A2 every field is at least 16 px on a phone and the page text is 14 px', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route('**/v1/**', route => route.fulfill({ json: { pending: [] } }));
  await page.goto('/e2e/design-system.html');
  const sizes = await page.locator('input:not([type=checkbox]), textarea, select').evaluateAll(nodes => nodes.map(node => parseFloat(getComputedStyle(node).fontSize)));
  expect(sizes.length).toBeGreaterThanOrEqual(3);
  expect(Math.min(...sizes)).toBeGreaterThanOrEqual(16);
  expect(await page.evaluate(() => parseFloat(getComputedStyle(document.body).fontSize))).toBe(14);
});

test('Phase A1 A4 A5 buttons, segmented choice and status badges read as states, not colours alone', async ({ page }) => {
  await page.route('**/v1/**', route => route.fulfill({ json: { pending: [] } }));
  await page.goto('/e2e/design-system.html');
  const style = (locator: import('@playwright/test').Locator, property: string, pseudo?: string) =>
    locator.evaluate((node, [name, part]) => getComputedStyle(node, part || null).getPropertyValue(name), [property, pseudo ?? '']);
  const disabled = page.getByRole('button', { name: 'Send disabled' });
  await expect(disabled).toBeDisabled();
  expect(await style(disabled, 'border-top-color'), 'a disabled primary button loses its brand border').toBe(await toRgb(page, '--border'));
  const primary = page.getByRole('button', { name: 'Confirm change' });
  expect(await style(primary, 'background-color')).toBe(await toRgb(page, '--primary'));
  const group = page.getByRole('group', { name: 'Mode' });
  const chosen = group.getByRole('button', { name: 'Just talk' });
  const other = group.getByRole('button', { name: 'Make changes' });
  await expect(chosen).toHaveAttribute('aria-pressed', 'true');
  await expect(other).toHaveAttribute('aria-pressed', 'false');
  expect(await style(chosen, 'background-color'), 'the chosen option is a soft fill, not the primary fill').toBe(await toRgb(page, '--primary-soft'));
  expect(await style(chosen, 'content', '::before'), 'and carries a check').toContain('\u2713');
  await other.click();
  await expect(other).toHaveAttribute('aria-pressed', 'true');
  await expect(chosen).toHaveAttribute('aria-pressed', 'false');
  for (const [name, mark] of [['Ready', '\u2713'], ['Needs you', '!'], ['Failed', '\u00d7']] as const) {
    const badge = page.locator('.ui-badge').filter({ hasText: name });
    expect(await style(badge, 'content', '::before'), name).toContain(mark);
    await expect(badge).toHaveText(name); // the mark is decoration: the word is the status
  }
  expect(await style(page.locator('.ui-badge').filter({ hasText: 'Draft' }), 'content', '::before')).toBe('none');
  // REVIEW.md Phase A review 3: the mark is for a real status only; a label or a count in any tone has none.
  for (const name of ['Sensitive', 'Test']) expect(await style(page.locator('.ui-badge').filter({ hasText: name }), 'content', '::before'), name).toBe('none');
});

test('Phase A7 a field has its label above it, its helper text below it, a visible control edge and a muted placeholder', async ({ page }) => {
  await page.route('**/v1/**', route => route.fulfill({ json: { pending: [] } }));
  await page.goto('/e2e/design-system.html');
  const form = page.getByRole('form', { name: 'Sample form' });
  const labelled = await form.locator('input, textarea, select').evaluateAll(nodes => nodes.map(node => {
    const label = document.querySelector(`label[for="${node.id}"]`);
    const box = node.getBoundingClientRect(); const top = label?.getBoundingClientRect();
    return { id: Boolean(node.id), label: Boolean(label), above: Boolean(top && top.bottom <= box.top + 1) };
  }));
  expect(labelled).toEqual([{ id: true, label: true, above: true }, { id: true, label: true, above: true }, { id: true, label: true, above: true }]);
  const address = form.getByLabel('Website address');
  const hint = await address.getAttribute('aria-describedby');
  await expect(page.locator(`[id="${hint}"]`)).toHaveText('For example https://example.com');
  expect(await address.evaluate(node => getComputedStyle(node).borderTopColor)).toBe(await toRgb(page, '--input'));
  expect(await address.evaluate(node => getComputedStyle(node, '::placeholder').color)).toBe(await toRgb(page, '--subtle-foreground'));
});

test('Phase A6 the header says agentogami Studio (brand.md 15.2), from the shell messages', async ({ page }) => {
  await page.route('**/v1/**', route => route.fulfill({ json: { pending: [] } }));
  await page.goto('/e2e/design-system.html');
  await expect(page.locator('.shell-brand')).toContainText('agentogami');
  await expect(page.locator('.shell-brand')).toContainText('Studio');
  await expect(page.locator('.shell-brand')).toHaveAttribute('aria-label', 'agentogami Studio');
  expect(await page.locator('body').innerText()).not.toMatch(/fable/i);
});

test('Phase A review 2: the person\'s own message in the Design history sits on a soft bubble without an outline and the designer reply is flat text, in both themes', async ({ page }) => {
  await installDesignReads(page, 'test-workspace');
  await page.route('**/api/workspaces/*/brain/transcript', route => route.fulfill({ json: {
    session_id: 'brain:test-workspace', latest_run_id: null,
    messages: [{ role: 'user', parts: [{ kind: 'text', id: 'u1', text: 'Please answer questions about returns.' }] },
      { role: 'assistant', parts: [{ kind: 'text', id: 'a1', text: 'I can do that.' }] }] } }));
  await page.route('**/v1/**', route => route.fulfill({ json: { pending: [], workspaces: [] } }));
  await page.goto('/e2e/markdown.html?path=/workspaces/test-workspace/studio');
  const mine = page.getByRole('region', { name: 'Your message', exact: true });
  const theirs = page.getByRole('region', { name: 'Designer message', exact: true });
  await expect(mine).toBeVisible();
  for (const theme of ['light', 'dark']) {
    await page.locator('html').evaluate((element, value) => element.setAttribute('data-theme', value), theme);
    const look = (node: import('@playwright/test').Locator) => node.evaluate(element => { const style = getComputedStyle(element);
      return { background: style.backgroundColor, border: style.borderTopColor, padding: style.paddingTop }; });
    const you = await look(mine);
    expect(you.background, theme + ' own message fill').toBe(await toRgb(page, '--primary-soft'));
    expect(you.border, theme + ' own message has no outline').toMatch(/rgba\(0, 0, 0, 0\)|transparent/);
    expect(you.padding).toBe('10px');
    const designer = await look(theirs);
    // Calm chat: what the brain wrote is flat text on the page (no card), told apart by its brain mark and name.
    expect(designer.background, theme + ' designer message is flat on the page').toMatch(/rgba\(0, 0, 0, 0\)|transparent/);
    expect(designer.border).toMatch(/rgba\(0, 0, 0, 0\)|transparent/);
  }
});

// Design review v3: the sliding indicator follows its tab when the tab itself changes width (a web font arriving, a label changing),
// not only when the whole row resizes.
test('the tab indicator follows a tab whose width changes without the row changing', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.route('**/v1/**', route => route.fulfill({ json: { pending: [] } }));
  await page.goto('/e2e/design-system.html');
  const tab = page.getByRole('tab', { name: 'Overview' });
  await expect(tab).toHaveAttribute('aria-selected', 'true');
  const widths = () => page.evaluate(() => ({
    indicator: parseFloat(document.querySelector<HTMLElement>('[role="tablist"]')!.style.getPropertyValue('--tab-w')),
    tab: document.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')!.offsetWidth }));
  await expect.poll(widths).toEqual(expect.objectContaining({ indicator: (await widths()).tab }));
  await page.addStyleTag({ content: '[role="tab"][aria-selected="true"] { padding-inline: 3rem; }' });
  await expect.poll(async () => { const { indicator, tab } = await widths(); return Math.abs(indicator - tab); }).toBeLessThan(1);
  expect((await widths()).tab).toBeGreaterThan(100);
});

// Design review v3: Studio's figures (.nums) are tabular with a plain zero; the slashed zero stays with the monospace face (.mono).
test('numbers are tabular with a plain zero; the monospace face keeps the slashed zero', async ({ page }) => {
  await page.route('**/v1/**', route => route.fulfill({ json: { pending: [] } }));
  await page.goto('/e2e/design-system.html');
  await expect(page.getByRole('tab', { name: 'Overview' })).toBeVisible();
  const variants = await page.evaluate(() => Object.fromEntries(['nums', 'mono'].map(name => {
    const element = document.createElement('span'); element.className = name; element.textContent = '0123'; document.body.append(element);
    const value = getComputedStyle(element).fontVariantNumeric; element.remove(); return [name, value]; })));
  expect(variants).toEqual({ nums: 'tabular-nums', mono: 'tabular-nums slashed-zero' });
});
