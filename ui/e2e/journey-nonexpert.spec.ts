import { expect, test, type Locator, type Page } from '@playwright/test';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sseStream } from './e2e-b-lib';
import { journeyHost, moveTo, STEPS, WS, type JourneyState, type Step } from './journey-fixtures';

/** The journey meter (Studio redesign plan 2026-11-29, slice 1 and section 6). A non-expert walks one agent through every state, from the
 * designer's first turn to a switched version, and at each step the meter looks at the first screen of the agent (the address the person
 * lands on, 1440 x 900, no scrolling by the person, no tab change) and asks one question: can the person see what is happening, or the one
 * thing they can do now? A step where they cannot is a dead end. It also counts the visible buttons and links, the screens a step needs,
 * and the clicks from "built" to "live".
 *
 * The meter writes its numbers to `build/journey-meter/<label>.json` (label from JOURNEY_LABEL, default "current") and to the test's
 * annotations, so a run on the old UI is the baseline and a run on the new one the result. It fails on any dead end, more than 8
 * buttons on the first agent screen, or a missed target, unless `JOURNEY_BASELINE=1` (a baseline run of an older UI). SHOT_DIR, when set, receives one screenshot per step.
 *
 * Slice 13: the meter runs in English and in Persian. The probes are written once, in English; a Persian run looks for the same
 * messages by their keys in Studio's message files. It also counts the visible buttons (not links) on each step's first screen: at most 8 (plan section 6). */
type Language = 'en' | 'fa';
const MESSAGES = join(dirname(fileURLToPath(import.meta.url)), '../src/i18n/messages');
function messagesOf(language: Language): Record<string, string> {
  const files = readdirSync(MESSAGES).filter(name => name === `${language}.json` || name.endsWith(`.${language}.json`)).sort();
  return Object.assign({}, ...files.map(name => JSON.parse(readFileSync(join(MESSAGES, name), 'utf8')) as Record<string, string>));
}
const EN = messagesOf('en');
const FA = messagesOf('fa');
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A message as a pattern: its variables match any digits (Latin or Persian) or words, its isolate marks are optional. */
const pattern = (text: string) => escape(text.replace(/[\u2066-\u2069]/g, '')).replace(/\\\{\w+\\\}/g, '.+?');
/** The English probe in `language`: the same messages, found by the keys whose English text the probe matches (whole, for a button;
 * anywhere, for words on screen). `keys` narrows where a "see" probe may look: the strip's and the cards' own words. */
function inLanguage(probe: RegExp, language: Language, whole: boolean, keys: (key: string) => boolean = () => true): RegExp {
  if (language === 'en') return probe;
  // a message's variables are read as a number, so "Read {n} pages" is found by /^Read \d+ pages?$/ (re-score 2026-12-02)
  const sample = (text: string) => text.replace(/[\u2066-\u2069]/g, '').replace(/\{\w+\}/g, '1');
  const found = Object.entries(EN).filter(([key, text]) => keys(key) && FA[key] && (whole ? probe.test(sample(text)) && new RegExp(`^(?:${probe.source})$`, probe.flags).test(sample(text)) : probe.test(sample(text))))
    .map(([key]) => pattern(FA[key]));
  return new RegExp([probe.source, ...found.map(text => whole ? `^${text}$` : text)].join('|'), probe.flags);
}
const words = (language: Language, key: string) => (language === 'fa' ? FA : EN)[key] ?? EN[key];
type Probe = { step: Step; kind: 'act'; action: RegExp } | { step: Step; kind: 'see'; signal: RegExp };
const PROBES: Probe[] = [
  { step: 'working', kind: 'see', signal: /\bworking\b|\breading\b|\blooking\b/i },
  { step: 'quiet', kind: 'see', signal: /finished (its|the) turn/i },
  { step: 'pages', kind: 'act', action: /^Read \d+ pages?$/ },
  { step: 'key', kind: 'act', action: /^Save the key$|^Add the key$/ },
  { step: 'build', kind: 'act', action: /Approve and build/ },
  { step: 'testing', kind: 'act', action: /^(Approve and )?go live$/i },
  { step: 'built', kind: 'act', action: /^(Approve and )?go live$|^Approve this exact specification$/i },
  { step: 'try', kind: 'act', action: /^Try it( here)?$/ },
  { step: 'going-live', kind: 'see', signal: /going live|starting/i },
  { step: 'live', kind: 'see', signal: /\blive\b/i },
  // the header's "Go live with version N" (its menu holds the card's own switch) is on every first screen
  { step: 'new-version', kind: 'act', action: /^Switch to (this )?version( \d+)?$|^See what changed$|^Go live with version \d+$/ },
  { step: 'trouble', kind: 'act', action: /^Try again$|^Send the same message again$/ },
];

/** True when the element is drawn and inside the viewport, after every scroll container's clipping (IntersectionObserver, root = viewport),
 * and nothing is drawn over its middle (re-score 2026-12-02, item 1: on a phone the docked message box covered the card's one action, which
 * the observer alone counts as visible). */
async function inView(locator: Locator): Promise<boolean> {
  if (!(await locator.isVisible().catch(() => false))) return false;
  return locator.evaluate(element => new Promise<boolean>(resolve => {
    const observer = new IntersectionObserver(entries => {
      observer.disconnect();
      if (!entries[0].isIntersecting || entries[0].intersectionRatio <= 0.5) { resolve(false); return; }
      const box = element.getBoundingClientRect();
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      resolve(hit !== null && (hit === element || element.contains(hit)));
    });
    observer.observe(element);
  })).catch(() => false);
}

/** After a jump settles (a smooth scroll), the card's own action must be on screen and uncovered: the strip only jumps to it. */
async function landsOnAction(page: Page, action: RegExp): Promise<boolean> {
  for (let tries = 0; tries < 20; tries++) {
    if (await firstVisible(page, action)) return true;
    await page.waitForTimeout(150);
  }
  return false;
}

async function firstVisible(page: Page, name: RegExp): Promise<Locator | null> {
  // an action that acts comes before one that only opens a menu holding it (the page header's Go live): the fewest clicks are counted
  for (const menus of [false, true]) for (const role of ['button', 'link'] as const) {
    const all = page.getByRole(role, { name });
    const count = await all.count();
    for (let index = 0; index < count; index++) {
      // the strip and the dock only jump to a card: the action itself is the card's own button
      const jumper = await all.nth(index).evaluate(element => !!element.closest('nav, [role="region"][aria-label="Where things stand"]'));
      const opensMenu = await all.nth(index).evaluate(element => element.hasAttribute('aria-haspopup'));
      if (!jumper && opensMenu === menus && await inView(all.nth(index))) return all.nth(index);
    }
  }
  return null;
}

/** Text in the viewport only: the words a person can read without scrolling. */
async function viewportText(page: Page): Promise<string> {
  return page.evaluate(() => {
    const out: string[] = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (!parent || !node.textContent?.trim() || parent.closest('[hidden],[aria-hidden="true"]')) continue;
      const r = parent.getBoundingClientRect();
      const style = getComputedStyle(parent);
      if (r.width === 0 || r.height === 0 || r.bottom <= 0 || r.top >= innerHeight || style.visibility === 'hidden' || style.display === 'none') continue;
      // clipped away by a scroll container
      let clipped = false;
      for (let box = parent.parentElement; box; box = box.parentElement) {
        const overflow = getComputedStyle(box).overflowY;
        if (overflow === 'auto' || overflow === 'scroll' || overflow === 'hidden') {
          const c = box.getBoundingClientRect();
          if (r.bottom <= c.top || r.top >= c.bottom) { clipped = true; break; }
        }
      }
      if (!clipped) out.push(node.textContent.trim());
    }
    return out.join(' ');
  });
}

async function visibleControls(page: Page, selector = 'button, a[href], [role="button"]'): Promise<number> {
  return page.evaluate(selector => [...document.querySelectorAll(selector)].filter(element => {
    const r = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < innerHeight && style.visibility !== 'hidden' && !element.closest('[hidden]');
  }).length, selector);
}

/** The strip's own next step (slice 2): a button or link inside the "Where things stand" region that is on screen. */
async function stripAction(page: Page): Promise<Locator | null> {
  const strip = page.getByRole('region', { name: 'Where things stand' });
  if (!(await strip.isVisible().catch(() => false))) return null;
  const action = strip.getByRole('button').or(strip.getByRole('link')).first();
  return (await action.count()) > 0 && await inView(action) ? action : null;
}

type Row = { step: Step; width: number; deadEnd: boolean; how: string; controls: number; buttons: number; screens: number; clicks?: number };

async function settle(page: Page) {
  // Every read the first screen makes has answered once the conversation shows its first message.
  await expect(page.getByText('Help my customers with return questions from my shop website.')).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(700);
}

async function measure(page: Page, state: JourneyState, probe: Probe, width: number, language: Language): Promise<Row> {
  moveTo(state, probe.step);
  state.posts.length = 0;
  await page.goto(`/workspaces/${WS}/agent/design`);
  await settle(page);
  const controls = await visibleControls(page);
  const buttons = await visibleControls(page, 'button, [role="button"]');
  const dir = process.env.SHOT_DIR;
  if (dir) { mkdirSync(dir, { recursive: true }); await page.screenshot({ path: join(dir, `journey-${probe.step}-${width}-${language}.png`) }); }
  if (probe.kind === 'see') {
    const text = await viewportText(page);
    const seen = inLanguage(probe.signal, language, false, key => /^(strip|card|dock)\./.test(key)).test(text);
    return { step: probe.step, width, deadEnd: !seen, how: seen ? 'state shown' : 'nothing on the first screen says what is happening', controls, buttons, screens: 1 };
  }
  const action = inLanguage(probe.action, language, true);
  const direct = await firstVisible(page, action);
  const viaStrip = direct ? null : await stripAction(page);
  const row: Row = { step: probe.step, width, deadEnd: !direct && !viaStrip, controls, buttons, screens: 1,
    how: direct ? 'action on screen' : viaStrip ? 'one click on the status strip' : 'the action is not on the first screen' };
  // Re-score 2026-12-02, item 1: a jump must land on the card's own action, on screen and not under the docked message box.
  if (viaStrip && probe.step !== 'built' && (await viaStrip.getAttribute('href'))?.startsWith('#card-')) {
    await viaStrip.click();
    if (!(await landsOnAction(page, action))) { row.deadEnd = true; row.how = 'the strip jumps, but the card\'s action is off screen or covered'; }
  }
  if (probe.step === 'built' && (direct || viaStrip)) {
    // Clicks from "built" to "live": press what is offered until the deliver click is recorded (at most 3).
    let clicks = 0;
    for (; clicks < 3 && !state.posts.some(post => post.path.endsWith('/designer/deliver')); ) {
      const next = await firstVisible(page, action) ?? await stripAction(page);
      if (!next) break;
      await next.click(); clicks++;
      await page.waitForTimeout(600);
    }
    row.clicks = clicks;
  }
  if (probe.step === 'try' && direct) {
    const before = new URL(page.url()).pathname;
    await direct.click();
    await expect(page.getByRole('textbox', { name: /Message your agent|Ask your agent|Your message/ }).first()).toBeVisible({ timeout: 8000 }).catch(() => undefined);
    row.screens = new URL(page.url()).pathname === before ? 1 : 2;
  }
  return row;
}

const VIEWPORTS = [{ width: 1440, height: 900 }, { width: 390, height: 844 }] as const;

/** The screen a pathname is, in the person's words: Home, the old build page, an agent's tab (Talk is `design`), or another page. */
function screenOf(pathname: string): string {
  if (pathname === '/') return 'home';
  if (pathname === '/new') return 'new';
  const tab = /^\/workspaces\/[^/]+\/agent\/([^/]+)/.exec(pathname)?.[1];
  return tab === 'design' || tab === 'talk' ? 'talk' : tab ?? pathname;
}

/** Studio redesign plan section 6, "Screens the journey visits" (slice 7): the person starts on Home with nothing, describes the job, and
 * follows what the UI offers until the agent's Talk is open; the twelve steps above happen in Talk (each measured on its first screen);
 * once the agent is live they open its conversations. Every distinct screen on the way is counted, and a screen where the next thing to
 * press is not on the first screen is a dead end. The target is 3 screens (Home, Talk, Conversations) and no dead end. */
/** Slice 13: the targets are met, so they hold by default; JOURNEY_BASELINE=1 measures an older UI without failing on it. */
const STRICT = process.env.JOURNEY_BASELINE !== '1';
const LOOKS = (['en', 'fa'] as const).flatMap(language => VIEWPORTS.map(viewport => ({ language, viewport })));
const speak = (page: Page, language: Language) => page.addInitScript(lang => { try { localStorage.setItem('agentogami_studio_language', lang); } catch { /* optional */ } }, language);

for (const { language, viewport } of LOOKS) {
  const look = `${viewport.width}-${language}`;
  test(`the journey's screens: from an empty Home to a live agent's conversations (${look})`, async ({ page }, info) => {
    test.setTimeout(120_000);
    await speak(page, language);
    const state = await journeyHost(page, 'working');
    const events = await sseStream(page);
    const screens: string[] = [];
    const deadEnds: string[] = [];
    const visit = () => { const screen = screenOf(new URL(page.url()).pathname); if (screens.at(-1) !== screen) screens.push(screen); };
    const brief = 'Help my customers with return questions from my shop website.';
    try {
      await page.setViewportSize(viewport);
      await page.goto('/');
      visit();
      const box = page.getByRole('textbox', { name: words(language, 'homeChat.label'), exact: true });
      await box.fill(brief);
      await page.getByRole('button', { name: words(language, 'homeChat.ask'), exact: true }).click();
      // the brain's card: whatever control it is, it must be on the first screen once the turn has ended
      const card = page.getByRole('button', { name: 'Build my returns helper' }).or(page.getByRole('link', { name: 'Build my returns helper' }));
      await expect(card.first()).toBeVisible({ timeout: 15_000 });
      // the thread follows the brain's answer to its end (a smooth scroll): the card's button must then be on screen, above the box
      let onScreen = false;
      for (let tries = 0; tries < 20 && !onScreen; tries++) { onScreen = await inView(card.first()); if (!onScreen) await page.waitForTimeout(150); }
      if (!onScreen) deadEnds.push('home: the card is not on the first screen');
      await card.first().click();
      // follow what the UI offers until the agent's Talk is open (the old build page asked for one more Send)
      for (let hop = 0; hop < 3 && screenOf(new URL(page.url()).pathname) !== 'talk'; hop++) {
        await page.waitForURL(url => screenOf(url.pathname) !== screens.at(-1), { timeout: 8000 }).catch(() => undefined);
        visit();
        if (screenOf(new URL(page.url()).pathname) === 'talk') break;
        const next = page.getByRole('button', { name: words(language, 'studio.send'), exact: true });
        if (!(await next.count()) || !(await inView(next.first()))) { deadEnds.push(`${screens.at(-1)}: nothing to press on the first screen`); break; }
        await next.first().click();
      }
      await page.waitForURL(url => screenOf(url.pathname) === 'talk', { timeout: 8000 });
      visit();
      expect(state.home.created, 'one agent is made on the way').toBe(1);
      await settle(page);
      // the twelve steps happen here (the meter below measures each one); the agent goes live, and its conversations are one click away
      moveTo(state, 'live');
      await page.reload();
      await settle(page);
      const conversations = page.getByRole('link', { name: words(language, 'tab.conversations'), exact: true });
      if (!(await conversations.count()) || !(await inView(conversations.first()))) deadEnds.push('talk: Conversations is not on the first screen');
      else { await conversations.first().click(); await page.waitForURL(url => screenOf(url.pathname) === 'conversations'); visit(); }
    } finally { await events.close(); }
    const label = `${process.env.JOURNEY_LABEL ?? 'current'}-${look}`;
    const summary = { label, screens, count: new Set(screens).size, deadEnds };
    mkdirSync('../build/journey-meter', { recursive: true });
    writeFileSync(`../build/journey-meter/${label}-screens.json`, JSON.stringify(summary, null, 2));
    info.annotations.push({ type: 'journey-screens', description: JSON.stringify(summary) });
    console.log(`journey screens (${label}): ${summary.count} [${screens.join(' > ')}]; dead ends: ${deadEnds.length ? deadEnds.join('; ') : 'none'}`);
    expect(screens[0]).toBe('home');
    if (STRICT) {
      expect(screens, 'the journey visits Home, Talk and Conversations, and nothing else').toEqual(['home', 'talk', 'conversations']);
      expect(deadEnds, 'dead ends on the way').toEqual([]);
    }
  });

  test(`the non-expert journey: at every step the first screen shows what is happening or the one thing to do (${look})`, async ({ page }, info) => {
    test.setTimeout(300_000);
    await speak(page, language);
    const state = await journeyHost(page, 'working');
    const events = await sseStream(page);
    const rows: Row[] = [];
    try {
      await page.setViewportSize(viewport);
      for (const probe of PROBES) rows.push(await measure(page, state, probe, viewport.width, language));
    } finally { await events.close(); }
    const label = `${process.env.JOURNEY_LABEL ?? 'current'}-${look}`;
    // the first agent screen: where the person lands once the designer has the job (the designer at work, then its turn ended)
    const first = rows.filter(row => row.step === 'working' || row.step === 'quiet');
    const summary = { label, deadEnds: rows.filter(row => row.deadEnd).map(row => row.step), rows,
      builtToLiveClicks: rows.find(row => row.step === 'built')?.clicks ?? null,
      maxControls: Math.max(...rows.map(row => row.controls)), firstScreenButtons: Math.max(...first.map(row => row.buttons)),
      maxButtons: Math.max(...rows.map(row => row.buttons)), screensForTry: rows.find(row => row.step === 'try')?.screens ?? null };
    mkdirSync('../build/journey-meter', { recursive: true });
    writeFileSync(`../build/journey-meter/${label}.json`, JSON.stringify(summary, null, 2));
    info.annotations.push({ type: 'journey', description: JSON.stringify(summary) });
    console.log(`journey meter (${label}): first agent screen ${summary.firstScreenButtons} buttons\n` + rows.map(row => `  ${row.step.padEnd(12)} ${row.deadEnd ? 'DEAD END' : 'ok      '} ${row.how}; ${row.buttons} buttons, ${row.controls} buttons and links`
      + (row.clicks !== undefined ? `; ${row.clicks} clicks to live` : '') + (row.step === 'try' ? `; ${row.screens} screens` : '')).join('\n'));
    expect(rows.map(row => row.step)).toEqual([...STEPS]);
    expect(rows.every(row => row.controls > 0)).toBe(true);
    if (STRICT) {
      expect(summary.deadEnds, 'dead ends on the first screen').toEqual([]);
      expect(summary.firstScreenButtons, 'visible buttons on the first agent screen').toBeLessThanOrEqual(8);
      // a phone has room for the strip's one action and the card's; the clicks from built to live are counted on a wide screen
      if (viewport.width === 1440) expect(summary.builtToLiveClicks, 'clicks from built to live').toBe(1);
      expect(summary.screensForTry, 'screens to try the built agent').toBe(1);
    }
  });
}
