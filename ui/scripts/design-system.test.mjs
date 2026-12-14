import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { cpSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { checkDesignSystem, checkTokens, contrast, legacyFiles, parseColour, readTokens, studioCss } from './check-design-system.mjs';
import { visibleTextProblems } from '../src/components/ui/plain-words.mjs';

const root = resolve(import.meta.dirname, '..');
/** A disposable copy laid out as the repo is: the Studio (`copy`, its src/ is copied by each test) beside packages/brand. Remove `top`. */
function studioCopy(base, prefix) {
  const top = mkdtempSync(resolve(base, prefix));
  cpSync(resolve(root, '../packages/brand'), resolve(top, 'packages/brand'), { recursive: true });
  return { top, copy: resolve(top, 'ui') };
}
test('T05.23a foundation has five type sizes and no shell inline styles', () => {
  const css = studioCss(root);
  assert.equal(new Set(css.match(/--text-(?:xs|sm|md|lg|xl)(?=\s*:)/g)).size, 5,
    'the foundation must define exactly five text sizes');
  assert.doesNotMatch(readFileSync(resolve(root, 'src/App.tsx'), 'utf8'), /style=\{/,
    'the shell must use tokens through classes, without inline styles');
});

test('T05.23a checker rejects planted raw colour, inline style and faint contrast', () => {
  const base = resolve(tmpdir(), 'b0523');
  mkdirSync(base, { recursive: true });
  const { top, copy } = studioCopy(base, 'style-');
  try {
    cpSync(resolve(root, 'src'), resolve(copy, 'src'), { recursive: true });
    assert.deepEqual(checkDesignSystem(copy), [], 'both actual themes must pass before plants');
    const component = resolve(copy, 'src/components/ui/Plant.tsx');
    writeFileSync(component, 'export const Plant = () => <p className="text-white">Hello</p>;');
    assert.ok(checkDesignSystem(copy).some(error => error.includes('raw colour')));
    writeFileSync(component, 'export const Plant = () => <p style={{padding: 2}}>Hello</p>;');
    assert.ok(checkDesignSystem(copy).some(error => error.includes('inline style')));
    writeFileSync(component, 'export const Plant = () => <p>BUILD DIRTY</p>;');
    assert.ok(checkDesignSystem(copy).some(error => error.includes('plain words')));
    rmSync(component);
    const tokens = resolve(copy, '../packages/brand/tokens.css');
    writeFileSync(tokens, readFileSync(tokens, 'utf8').replace('--subtle-foreground: #5f6480', '--subtle-foreground: #f2f2f2'));
    assert.ok(checkDesignSystem(copy).some(error => error.includes('light: subtle-foreground/')));
  } finally { rmSync(top, { recursive: true, force: true }); }
});
// the brand package (packages/brand) is the one source of the logo, the mark, the avatar and the Lagoon tokens for the Studio and
// the site. The Studio keeps no copy: no src/brand folder and no token block of its own, only the import; and the package itself is still
// held to the no-raw-colour rule outside its tokens.css.
test(' the Studio takes the brand and the tokens from packages/brand, keeps no copy, and the package gets no raw colour', () => {
  assert.ok(!existsSync(resolve(root, 'src/brand')), 'ui/src/brand must not come back: the brand lives in packages/brand');
  const own = readFileSync(resolve(root, 'src/index.css'), 'utf8');
  assert.match(own, /@import "@agentogami\/brand\/tokens\.css";/, 'index.css imports the shared tokens');
  // Its one :root block is the print override inside @media print (a dark page prints light), which is the Studio's own rule.
  const bare = own.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(bare, /:root\s*\{|(?<![\w-])--(?:primary|ai)\s*:/, 'index.css defines no token block of its own');
  const darkBlocks = [...bare.matchAll(/:root\[data-theme="dark"\]\s*\{/g)];
  assert.equal(darkBlocks.length, 1, 'index.css has no dark token block but the print override');
  const print = /@media print\s*\{\s*:root\[data-theme="dark"\]\s*\{([^}]+)\}/.exec(bare);
  assert.ok(print && print.index <= darkBlocks[0].index, 'the one dark block is the print override');
  // The print override copies the light block's values (paper is white: only --background is its own); a token change in the package
  // that the override does not follow is caught here.
  const light = readTokens(readFileSync(resolve(root, '../packages/brand/tokens.css'), 'utf8')).light;
  for (const [, name, value] of print[1].matchAll(/--([\w-]+)\s*:\s*([^;]+);/g))
    if (name !== 'background') assert.equal(value.trim(), light[name], `print override --${name} follows the light token`);
  // The e2e stacks build the UI from a `git archive` of the tree: ui/ cannot build without packages/brand beside it.
  for (const script of ['tests_e2e/lane_b/stack/build.sh', 'tests_e2e/e2e_a/build_ui.sh'])
    for (const line of readFileSync(resolve(root, '..', script), 'utf8').split('\n').filter(line => /git -C \S+ archive .*\bui\b/.test(line)))
      assert.match(line, /packages\/brand/, `${script} archives packages/brand with ui`);
  assert.match(readFileSync(resolve(root, 'src/chat/styles.ts'), 'utf8'), /from '@agentogami\/brand\/tokens\.css\?raw'/, 'the chat and widget read the same tokens');
  const base = resolve(tmpdir(), 'd410');
  mkdirSync(base, { recursive: true });
  const { top, copy } = studioCopy(base, 'brand-');
  try {
    cpSync(resolve(root, 'src'), resolve(copy, 'src'), { recursive: true });
    assert.deepEqual(checkDesignSystem(copy), [], 'the real tree passes before plants');
    for (const [file, plant] of [['BrandMark.tsx', '\nexport const plant = <p className="text-white">x</p>;'], ['brand-motion.css', '\n.plant { color: #ff0000; }']]) {
      const path = resolve(top, 'packages/brand', file);
      const original = readFileSync(path, 'utf8');
      writeFileSync(path, original + plant);
      assert.ok(checkDesignSystem(copy).includes(`packages/brand/${file}: raw colour outside tokens`), file);
      writeFileSync(path, original);
    }
  } finally { rmSync(top, { recursive: true, force: true }); }
});
test('T05.23a contrast uses WCAG luminance and plain words catch supplied IDs', () => {
  assert.equal(contrast('#000000', '#ffffff'), 21);
  assert.equal(contrast('#777777', '#ffffff').toFixed(2), '4.48');
  // The Indigo tokens are hex (#rrggbb, or #rrggbbaa for a tint); OKLCH is still read: white and black, and the dark action colour against its canvas.
  assert.equal(contrast('oklch(1 0 0)', 'oklch(0 0 0)').toFixed(2), '21.00');
  assert.equal(contrast('oklch(0.765 0.131 192)', '#060e20').toFixed(1), contrast('#04ccc8', '#060e20').toFixed(1));
  assert.equal(contrast('#ffffff', '#4f46e5').toFixed(1), '6.3', 'white on the light action colour');
  assert.ok(parseColour('#4f46e51a').alpha > 0.09 && parseColour('#4f46e51a').alpha < 0.11, 'a tint carries its alpha');
  assert.deepEqual(visibleTextProblems('Agent workspace-123 BUILD DIRTY', ['workspace-123']), ['BUILD DIRTY', 'workspace-123']);
});

test('T05.24 Home accepts type token references and rejects raw Tailwind and CSS sizes', () => {
  const base = resolve(tmpdir(), 'b0524');
  mkdirSync(base, { recursive: true });
  const { top, copy } = studioCopy(base, 'type-scale-');
  assert.ok(copy.startsWith(base + sep), 'the disposable copy must remain in the intended temp directory');
  try {
    mkdirSync(resolve(copy, 'src/components'), { recursive: true });
    cpSync(resolve(root, 'src/index.css'), resolve(copy, 'src/index.css'));
    const component = resolve(copy, 'src/components/TypeScale.css');
    writeFileSync(component, ['xs', 'sm', 'md', 'lg', 'xl']
      .map(size => `.type-${size} { font-size: var(--text-${size}); }`).join('\n'));
    assert.deepEqual(checkDesignSystem(copy), [], 'all five type tokens are valid in component CSS');
    for (const size of ['text-xs', 'text-sm', 'text-base', 'text-lg', 'text-xl', 'text-2xl', 'text-[14px]']) {
      writeFileSync(component, `.plant { @apply ${size}; }`);
      assert.ok(checkDesignSystem(copy).some(error => error.includes('text size outside scale')), size);
    }
    for (const size of ['14px', '1.2rem', 'var(--text-2xl)']) {
      writeFileSync(component, `.plant { font-size: ${size}; }`);
      assert.ok(checkDesignSystem(copy).some(error => error.includes('text size outside scale')), size);
    }
  } finally { rmSync(top, { recursive: true, force: true }); }
});

// REVIEW.md Phase A, A1: the pairs a person must see but not read need 3:1, and the placeholder needs the text ratio.
const indexCss = studioCss(root); // the brand package's tokens.css, then index.css, as the browser reads them
test('Phase A1 control edges, the focus ring and the placeholder are checked (design kit v2 names)', () => {
  assert.deepEqual(checkTokens(indexCss), []);
  const plant = (from, to) => { assert.ok(indexCss.includes(from), from); return checkTokens(indexCss.replace(from, to)); };
  assert.ok(plant('--input: #80859f', '--input: #e4e6f0').some(error => error.includes('light: input/')),
    'a pale control edge fails the 3:1 rule');
  assert.ok(plant('--primary-soft: #4f46e51a', '--primary-soft: #4f46e5e6').some(error => error.includes('primary/primary-soft')),
    'the selected-tab bar must show against the tab fill');
  assert.ok(plant('--ring: #4f46e5', '--ring: #e4e6f0').some(error => error.includes('ring/')), 'a pale focus ring fails');
  assert.ok(plant('::placeholder { color: var(--subtle-foreground)', '::placeholder { color: var(--border)').some(error => error.includes('placeholder')),
    'a placeholder in a decor colour fails');
  assert.ok(plant('--muted-foreground: #474b63', '--muted-foreground: #c0c3d6').some(error => error.includes('muted-foreground/')),
    'muted text under 4.5:1 fails');
  assert.ok(plant('--ai-text: #cbbeff', '--ai-text: #3b2a6e').some(error => error.includes('dark: ai-text/')),
    'the brain\'s text colour is checked in dark mode too');
  const dark = readTokens(indexCss);
  assert.ok(contrast(dark.dark.input, dark.dark['surface-1']) >= 3, 'dark control edge');
});
test('Phase A1 aliases resolve as the cascade does (dark overrides the light block, an alias written once follows it)', () => {
  const tokens = readTokens(indexCss);
  assert.equal(tokens.light['chart-1'], tokens.light.primary);
  assert.equal(tokens.dark['chart-1'], tokens.dark.primary);
  assert.notEqual(tokens.light.primary, tokens.dark.primary);
  assert.equal(tokens.dark['beam-head'], tokens.dark.primary);
  assert.notEqual(tokens.light.foreground, tokens.dark.foreground);
});
test('Indigo palette: the roles are indigo for action, lavender for the brain, turquoise for live and passed', () => {
  const { light, dark } = readTokens(indexCss);
  assert.equal(light.primary, '#4f46e5'); assert.equal(light['primary-hover'], '#4338ca'); assert.equal(light['primary-text'], '#4338ca');
  assert.equal(light.background, '#f6f7fb'); assert.equal(light['surface-1'], '#ffffff'); assert.equal(light['surface-3'], '#eef0fa');
  assert.equal(light.ai, '#6d44c4'); assert.equal(light.success, '#0d9488'); assert.equal(light['success-text'], '#0f766e'); assert.equal(light.destructive, '#c81e1e');
  assert.equal(dark.primary, '#5b54f0'); assert.equal(dark['primary-text'], '#a5a9ff'); assert.equal(dark.background, '#0c0d1c');
  assert.equal(dark.ai, '#b6a2ff'); assert.equal(dark.success, '#04ccc8'); assert.equal(dark.destructive, '#f87171');
  assert.notEqual(light.primary, light.ai, 'the action colour and the brain colour differ');
  assert.equal(light['brand-lavender'], '#b6a2ff'); assert.equal(light['brand-turquoise'], '#04ccc8'); assert.equal(dark['brand-lavender'], '#cbbeff');
});
test('Indigo type: Inter is the interface font, Mona Sans only the display font, no interface text under 13 px', () => {
  const { lightBlock } = readTokens(indexCss);
  assert.match(lightBlock, /--font-sans:\s*"Inter Variable",\s*"Vazirmatn Variable"/, 'Inter first, Vazirmatn kept for Persian');
  assert.match(lightBlock, /--font-display:\s*"Mona Sans Variable"/, 'Mona Sans is the display font');
  assert.doesNotMatch(lightBlock.match(/--font-sans:[^;]+;/)[0], /Mona Sans/, 'Mona Sans is not in the interface stack');
  for (const name of ['xs', 'sm', 'md', 'lg', 'xl']) {
    const rem = Number(new RegExp(`--text-${name}:\\s*([\\d.]+)rem`).exec(lightBlock)?.[1]);
    assert.ok(rem * 16 >= 13, `--text-${name} is at least 13 px`);
  }
  assert.match(lightBlock, /--text-sm: 0\.875rem;/, 'body is 14 px'); assert.match(lightBlock, /--text-md: 1rem;/, 'a phone field is 16 px'); assert.match(lightBlock, /--text-xl: 1\.5rem;/, 'page titles are 24 px');
  assert.match(lightBlock, /--title-stretch: 100%;/, 'titles are not extra wide');
});
test('Indigo palette: shifting the action hue (indigo 277 -> 260) keeps the pairs that follow the hue passing', () => {
  const shifted = indexCss.replace(/#4f46e5/g, '#3b6fe5').replace(/#4338ca/g, '#2f59c4');
  assert.notEqual(shifted, indexCss);
  assert.deepEqual(checkTokens(shifted), []);
});
test('Phase A2 a font size outside the five tokens or a weight outside the kit\'s four in index.css is rejected', () => {
  assert.ok(checkTokens(indexCss + '\n.plant { font-size: 13px; }').some(error => error.includes('text size outside scale')));
  assert.ok(checkTokens(indexCss + '\n.plant { font-weight: 700; }').some(error => error.includes('font weight')));
  assert.deepEqual(checkTokens(indexCss + '\n.plant { font-weight: 550; } .other { font-weight: var(--weight-title); }'), []);
  assert.match(indexCss, /--text-sm: 0\.875rem;/); assert.match(indexCss, /--text-xl: 1\.5rem;/);
});

test('Phase A6 the brand has one source, the page title repeats it and no client string names Fable or agentogami', () => {
  const base = resolve(tmpdir(), 'phaseA6');
  mkdirSync(base, { recursive: true });
  const { top, copy } = studioCopy(base, 'brand-');
  try {
    cpSync(resolve(root, 'src'), resolve(copy, 'src'), { recursive: true });
    cpSync(resolve(root, 'index.html'), resolve(copy, 'index.html'));
    assert.deepEqual(checkDesignSystem(copy), [], 'the real tree passes before plants');
    const catalogue = resolve(copy, 'src/i18n/messages/en.json');
    const original = readFileSync(catalogue, 'utf8');
    writeFileSync(catalogue, original.replace('"deletion.intro": "', '"deletion.intro": "Fable '));
    assert.ok(checkDesignSystem(copy).some(error => error.includes('placeholder brand')));
    writeFileSync(catalogue, original.replace('"deletion.intro": "', '"deletion.intro": "From agentogami-ui: '));
    assert.ok(checkDesignSystem(copy).some(error => error.includes('code name')));
    writeFileSync(catalogue, original.replace('"deletion.intro": "', '"deletion.intro": "Agentogami_UI '));
    assert.ok(checkDesignSystem(copy).some(error => error.includes('code name')), 'the match is case-insensitive');
    writeFileSync(catalogue, original.replace('"deletion.intro": "', '"deletion.intro": "agentogami Studio '));
    assert.deepEqual(checkDesignSystem(copy), [], 'the brand name itself is allowed');
    writeFileSync(catalogue, original);
    const persian = resolve(copy, 'src/i18n/messages/fa.json');
    const farsi = readFileSync(persian, 'utf8');
    writeFileSync(persian, farsi.replace('"deletion.intro": "', '"deletion.intro": "agentogami-ui '));
    assert.ok(checkDesignSystem(copy).some(error => error.includes('fa.json') && error.includes('code name')), 'the Persian catalogue is held to the same rule');
    writeFileSync(persian, farsi);
    const html = resolve(copy, 'index.html');
    writeFileSync(html, readFileSync(html, 'utf8').replace('<title>agentogami Studio</title>', '<title>Fable</title>'));
    assert.ok(checkDesignSystem(copy).some(error => error.includes('index.html')));
    const app = resolve(copy, 'src/App.tsx');
    writeFileSync(html, readFileSync(resolve(root, 'index.html'), 'utf8'));
    writeFileSync(app, readFileSync(app, 'utf8').replace("{t('shell.brand')}", 'Fable'));
    assert.ok(checkDesignSystem(copy).some(error => error.includes('App.tsx')));
  } finally { rmSync(top, { recursive: true, force: true }); }
  const english = JSON.parse(readFileSync(resolve(root, 'src/i18n/messages/shell.en.json'), 'utf8'))['shell.brand'];
  const persianBrand = JSON.parse(readFileSync(resolve(root, 'src/i18n/messages/shell.fa.json'), 'utf8'))['shell.brand'];
  assert.equal(english, 'agentogami Studio'); assert.equal(persianBrand, 'agentogami استودیو'); // brand.md 15.2: "agentogami" stays, "Studio" is translated, so the label holds the visible words (WCAG 2.5.3)
});

// REVIEW.md Phase A, A3: the mono-capitals plate grammar and the inline-style/tiny-text legacy files are gone.
test('Phase A3 no file is exempt from the style rules, and tracked capitals, odd weights and tiny text are rejected anywhere', () => {
  assert.equal(legacyFiles.size, 0, 'legacyFiles must stay empty');
  const base = resolve(tmpdir(), 'phaseA3');
  mkdirSync(base, { recursive: true });
  const { top, copy } = studioCopy(base, 'plate-');
  try {
    cpSync(resolve(root, 'src'), resolve(copy, 'src'), { recursive: true });
    assert.deepEqual(checkDesignSystem(copy), []);
    for (const file of ['components/ops/common.tsx', 'components/ops/OpsVault.tsx', 'screens/Studio.tsx', 'components/ErrorScreen.tsx']) {
      const path = resolve(copy, 'src', file);
      const original = readFileSync(path, 'utf8');
      for (const [plant, expected] of [
        ['\nexport const plant = <p className="mono text-[10.5px] uppercase tracking-widest">x</p>;', 'text size outside scale'],
        ['\nexport const plant = <p className="uppercase">x</p>;', 'tracked or capitalised label'],
        ['\nexport const plant = <p className="font-bold">x</p>;', 'font weight outside'],
        ['\nexport const plant = <p style={{ color: "red" }}>x</p>;', 'inline style'],
      ]) {
        writeFileSync(path, original + plant);
        assert.ok(checkDesignSystem(copy).some(error => error.startsWith(file) && error.includes(expected)), `${file}: ${expected}`);
      }
      writeFileSync(path, original);
    }
    const css = resolve(copy, 'src/components/ops/ops.css');
    writeFileSync(css, readFileSync(css, 'utf8') + '\n.plant { letter-spacing: .1em; text-transform: uppercase; font-weight: 700; }');
    const found = checkDesignSystem(copy);
    assert.ok(found.some(error => error.includes('tracked or capitalised label')) && found.some(error => error.includes('font weight')));
  } finally { rmSync(top, { recursive: true, force: true }); }
});

// Design kit v2 ratchet: the served chat page and the widget copy Studio's shared rules (.ui-markdown, .ui-button, .ui-secondary) out of
// index.css. A rule that spans several lines must come whole: a half-copied rule left an open brace that swallowed the chat's own
// stylesheet (the chat input fell to 13 px; chat-sources.spec.ts caught it).
test('design kit v2: the chat copies whole shared rules from index.css, braces balanced', async () => {
  const { sharedRules } = await import('../src/chat/sharedRules.ts');
  const shared = sharedRules(indexCss);
  assert.equal([...shared].filter(c => c === '{').length, [...shared].filter(c => c === '}').length, 'balanced braces');
  assert.match(shared, /\.ui-button \{[^}]*min-height: 2\.25rem;[^}]*\}/, 'the multi-line .ui-button rule is copied whole');
  assert.match(shared, /\.ui-button--primary:hover:not\(:disabled\)/);
  assert.match(shared, /\.ui-markdown a \{/);
  assert.doesNotMatch(shared, /\.shell-topbar|\.dev-ui/, 'only the shared rules');
});

test('design review v3: a production build has no /dev/ui page and no DevUi code (the route exists only in dev)', async () => {
  const { execFileSync } = await import('node:child_process');
  const { readdirSync } = await import('node:fs');
  const out = mkdtempSync(resolve(tmpdir(), 'devui-build-'));
  try {
    execFileSync(process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--outDir', out, '--emptyOutDir', '--logLevel', 'error'], { cwd: root, stdio: 'pipe' });
    const assets = resolve(out, 'assets');
    const bundle = readdirSync(assets).filter(name => name.endsWith('.js')).map(name => readFileSync(resolve(assets, name), 'utf8')).join('\n');
    assert.ok(bundle.length > 100_000, 'the build produced the app bundle');
    assert.doesNotMatch(bundle, /Every Studio primitive in its states/, 'DevUi must not ship');
    assert.doesNotMatch(bundle, /dev\/ui/, 'the route must not ship');
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test('design review v3: the widget (a shadow root on someone else\'s page) ships no Persian font file', async () => {
  const { execFileSync } = await import('node:child_process');
  const { readdirSync } = await import('node:fs');
  const out = mkdtempSync(resolve(tmpdir(), 'widget-build-'));
  try {
    execFileSync(process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--config', 'vite.widget.config.ts', '--outDir', out, '--logLevel', 'error'], { cwd: root, stdio: 'pipe' });
    const emitted = readdirSync(out, { recursive: true });
    assert.ok(emitted.includes('widget.js'), 'the widget is one script');
    assert.deepEqual(emitted.filter(name => /\.(?:woff2?|ttf|otf)$/i.test(String(name))), [], 'and no font file comes with it');
    assert.doesNotMatch(readFileSync(resolve(out, 'widget.js'), 'utf8'), /vazirmatn-[a-z-]*\.woff2|@font-face/i, 'no @font-face and no Vazirmatn file in the widget');
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test('design review v3: a font-face weight range is a descriptor, not a text weight; a rule\'s weight outside the kit\'s four is still rejected', () => {
  const base = resolve(tmpdir(), 'b0523');
  mkdirSync(base, { recursive: true });
  const { top, copy } = studioCopy(base, 'fontface-');
  try {
    cpSync(resolve(root, 'src'), resolve(copy, 'src'), { recursive: true });
    const sheet = resolve(copy, 'src/Plant.css');
    writeFileSync(sheet, '@font-face { font-family: "X"; font-weight: 100 900; src: url(x.woff2); }\n.ok { font-weight: 600; }');
    assert.deepEqual(checkDesignSystem(copy).filter(error => error.includes('Plant.css')), [], 'a variable font\'s weight range is allowed');
    writeFileSync(sheet, '@font-face { font-family: "X"; font-weight: 100 900; src: url(x.woff2); }\n.bad { font-weight: 700; }');
    assert.ok(checkDesignSystem(copy).some(error => error.includes('Plant.css: font weight outside')), 'a rule\'s weight still must be one of the four');
  } finally { rmSync(top, { recursive: true, force: true }); }
});

test('Persian names the agent with one word, دستیار, in every message (the stopped header said عامل while every other line said دستیار)', async () => {
  const { readdirSync } = await import('node:fs');
  const folder = resolve(root, 'src/i18n/messages');
  const found = readdirSync(folder).filter(name => name === 'fa.json' || name.endsWith('.fa.json')).flatMap(name =>
    Object.entries(JSON.parse(readFileSync(resolve(folder, name), 'utf8'))).filter(([, text]) => String(text).includes('عامل')).map(([key]) => `${name}: ${key}`));
  assert.deepEqual(found, []);
});
