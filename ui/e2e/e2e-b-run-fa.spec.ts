import { expect, test } from '@playwright/test';
import { viewAs } from './view-as';
import { PHONE, WS, approvalRow, mockHost, persian, runResult, shot, sseStream } from './e2e-b-lib';

// M6 (05.57), the run chrome in Persian: the mode control, the composer, the activity line and tool cards, the status line, the
// attachment row, the approval card, the Try pane. English stays as it was (the other e2e-b specs and every older spec check that).
const design = (run = '') => `/workspaces/${WS}/agent/design${run ? `?brain_run=${run}` : ''}`;
const noSideways = (page: import('@playwright/test').Page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

for (const [name, viewport] of [['desktop', { width: 1280, height: 1000 }], ['phone', PHONE]] as const) {
  test(`M6 the Design chat is Persian and right to left: mode control, composer, activity, tool card, status (${name})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await persian(page);
    const host = await mockHost(page);
    host.run = runResult({ status: 'running' });
    const events = await sseStream(page);
    try {
      await page.goto(design('run-1'));
      await events.connected(1);
      events.emit('tool.started', { tool_call_id: 't1', tool: 'run_code', preview: 'x' });
      await expect(page.locator('.app-shell')).toHaveAttribute('dir', 'rtl');
      const chat = page.locator('.designer-conversation');
      await expect(chat.locator('.studio-pane-title')).toHaveText('طراح شما');   // the designer's header, one name with its bubbles (re-score 2026-12-02, item 8)
      await expect(chat.getByText('تمرکز روی Blue Door FAQ')).toHaveCount(0);   // no focus chip on the agent's page: its title names the agent (re-score item 8)
      await expect(chat.getByText('حالت اجرای بعدی')).toHaveCount(0);   // the Chat | Work switch is an Advanced-view control (quick win 4)
      await expect(chat.getByRole('button', { name: 'ارسال', exact: true })).toBeVisible();
      await expect(chat.getByRole('button', { name: 'پیوست فایل' })).toBeVisible();
      await expect(chat.getByRole('button', { name: 'توقف', exact: true })).toBeVisible();
      await expect(page.locator('p[aria-label="Run activity"]')).toContainText('در حال اجرای یک اسکریپت در محیط امن');
      await expect(page.locator('p[aria-label="Run activity"]')).toContainText('ثانیه');   // the elapsed time in words of the language
      await expect(chat).not.toContainText(/Working|Waiting|Stop\b|Send\b|Attach files|Mode for the next run/);
      await shot(page, `m6-design-run-fa-${name}`);
      host.run = runResult({ status: 'completed', output: 'پاسخ ذخیره‌شده' });
      events.emit('run.completed', { generation: 1, segment_id: 's1' }, 1);
      await expect(chat.getByText('انجام شد', { exact: true })).toBeVisible();
      await expect(chat.getByText('ذخیره شد', { exact: true })).toBeVisible();
      await expect(chat.getByText('پاسخ ذخیره‌شده')).toBeVisible();                           // the agent's own words, as they were
      await page.getByRole('button', { name: /^چطور پاسخ داد/ }).click();
      await expect(page.getByLabel('گام‌های این پاسخ')).toContainText('یک اسکریپت در محیط امن اجرا شد');
      await shot(page, `m6-design-done-fa-${name}`);
      expect(await noSideways(page), 'no sideways scroll').toBe(true);
    } finally { await events.close(); }
  });
}

test('M6 the Chat | Work switch of Advanced view is Persian and right to left', async ({ page }) => {
  await viewAs(page, 'advanced');   // quick win 4: Simple view has no switch
  await persian(page);
  await mockHost(page);
  await page.goto(design(''));
  const mode = page.getByRole('group', { name: 'Mode for the next run' });
  await expect(mode.getByText('حالت اجرای بعدی')).toBeVisible();
  await expect(mode.getByRole('button', { name: 'گفتگو', exact: true })).toBeVisible();
  expect(await mode.evaluate(node => getComputedStyle(node).direction)).toBe('rtl');
});

test('M6 the approval card, the failed note and Resume are Persian, and the Try pane reads right to left', async ({ page }) => {
  await persian(page);
  const host = await mockHost(page);
  host.run = runResult({ status: 'waiting_approval', pending_approvals: ['ap-1'] });
  host.approvals = [approvalRow({ args: { objective: 'run the experiment abc', constraints: [], done_criteria: [], limits: {} } })];
  const events = await sseStream(page);
  try {
    await page.goto(design('run-1'));
    await expect(page.getByLabel('درخواست تأیید').locator('h3')).toHaveText('آماده‌سازی یک کار');
    host.run = runResult({ status: 'interrupted' });
    host.approvals = [];
    await page.goto(`/workspaces/${WS}/agent/try?try_run=run-1`);
    await expect(page.getByRole('button', { name: 'ادامه', exact: true })).toBeVisible();
    await expect(page.getByLabel('Agent response')).toContainText('قطع شد');
    await shot(page, 'm6-try-interrupted-fa');
    host.run = runResult({ status: 'failed' });
    await page.reload();
    await expect(page.getByLabel('Agent response')).toContainText('ناموفق');
    await expect(page.getByLabel('Agent response')).toContainText('سرویس هوش مصنوعی');
    await expect(page.getByRole('textbox', { name: 'به دستیار خود پیام بدهید' })).toBeVisible();
    await shot(page, 'm6-try-failed-fa');
  } finally { await events.close(); }
});
