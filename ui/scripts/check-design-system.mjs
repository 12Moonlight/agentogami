import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { resolve, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { forbiddenWords } from '../src/components/ui/plain-words.mjs';

// Exact migration debt, not a directory wildcard. Empty since REVIEW.md Phase A (A3) migrated the last legacy files; a file added here
// must be removed again (the design-system test asserts the set stays empty).
export const legacyFiles = new Set([]);
const rawColor = /#[\da-f]{3,8}\b|\b(?:rgb|rgba|hsl|hsla|oklch|oklab|lab|lch|color)\s*\(|\b(?:text|bg|border|fill|stroke)-(?:white|black|slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)(?:\b|-)|(?:color|background|fill|stroke)\s*:\s*(?:white|black|red|blue|green|gray|grey|teal|orange|yellow|purple)\b/i;
function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory()
    ? files(resolve(dir, entry.name)) : [resolve(dir, entry.name)]);
}
/** A colour as linear-light sRGB plus alpha, from `#rrggbb`, `#rrggbbaa` (the Indigo tokens are written in hex) or `oklch(L C H [/ a])`.
 * OKLCH -> OKLab -> LMS -> linear sRGB (Björn Ottosson's matrices, the CSS Color 4 conversion), clamped to the sRGB gamut. */
export function parseColour(value) {
  const text = (value ?? '').trim();
  const hex = /^#([\da-f]{6})([\da-f]{2})?$/i.exec(text);
  if (hex) {
    const rgb = hex[1].match(/../g).map(part => parseInt(part, 16) / 255)
      .map(channel => channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4);
    return { rgb, alpha: hex[2] === undefined ? 1 : parseInt(hex[2], 16) / 255 };
  }
  const ok = /^oklch\(\s*([\d.]+)(%?)\s+([\d.]+)\s+([\d.]+)(?:deg)?\s*(?:\/\s*([\d.]+)(%?))?\s*\)$/i.exec(text);
  if (!ok) return null;
  const l = Number(ok[1]) / (ok[2] ? 100 : 1), c = Number(ok[3]), h = Number(ok[4]) * Math.PI / 180;
  const alpha = ok[5] === undefined ? 1 : Number(ok[5]) / (ok[6] ? 100 : 1);
  const a = c * Math.cos(h), b = c * Math.sin(h);
  const l_ = (l + .3963377774 * a + .2158037573 * b) ** 3;
  const m_ = (l - .1055613458 * a - .0638541728 * b) ** 3;
  const s_ = (l - .0894841775 * a - 1.2914855480 * b) ** 3;
  const rgb = [4.0767416621 * l_ - 3.3077115913 * m_ + .2309699292 * s_,
    -1.2684380046 * l_ + 2.6097574011 * m_ - .3413193965 * s_,
    -.0041960863 * l_ - .7034186147 * m_ + 1.7076147010 * s_].map(channel => Math.min(1, Math.max(0, channel)));
  return { rgb, alpha };
}
const encode = channel => channel <= .0031308 ? channel * 12.92 : 1.055 * channel ** (1 / 2.4) - .055;
const decode = channel => channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4;
/** A translucent colour drawn over an opaque one, blended in gamma-encoded sRGB as the browser composites. */
export function over(top, base) {
  if (top.alpha >= 1) return top;
  return { rgb: top.rgb.map((channel, i) => decode(encode(channel) * top.alpha + encode(base.rgb[i]) * (1 - top.alpha))), alpha: 1 };
}
const luminance = colour => .2126 * colour.rgb[0] + .7152 * colour.rgb[1] + .0722 * colour.rgb[2];
export function contrast(a, b) {
  const values = [luminance(typeof a === 'string' ? parseColour(a) : a), luminance(typeof b === 'string' ? parseColour(b) : b)].sort((x, y) => y - x);
  return (values[0] + .05) / (values[1] + .05);
}
// Text pairs need 4.5:1; the pairs a person must see but not read (a control's edge, the selected-tab bar, the focus ring, the live dot)
// need 3:1 (WCAG 1.4.11). REVIEW.md Phase A, A1. A translucent token (the soft fills,
// the hairlines) is measured where the kit draws it: over a card (surface-1).
const surfaces = ['background', 'bg-sunken', 'code-bg', 'surface-1', 'surface-2', 'surface-3'];
const textPairs = [
  ...['foreground', 'muted-foreground', 'subtle-foreground'].flatMap(fg => surfaces.map(bg => [fg, bg])),
  ...['background', 'surface-1', 'surface-2', 'surface-3', 'primary-soft'].map(bg => ['primary-text', bg]),
  ['primary-foreground', 'primary'], ['primary-foreground', 'primary-hover'], ['ai-solid-foreground', 'ai-solid'],
  ...['background', 'surface-1', 'surface-2', 'ai-soft'].map(bg => ['ai-text', bg]),
  ...['background', 'surface-1', 'surface-2', 'success-soft'].map(bg => ['success-text', bg]),
  ...['background', 'surface-1', 'surface-2', 'warning-soft'].map(bg => ['warning-text', bg]),
  ...['background', 'surface-1', 'surface-2', 'destructive-soft', 'destructive-hover'].map(bg => ['destructive-text', bg]),
];
const nonTextPairs = [
  ['input', 'surface-1'], ['input', 'background'], ['input', 'bg-sunken'], ['primary', 'background'], ['primary', 'surface-1'],
  ['primary', 'primary-soft'], ['ring', 'background'], ['ring', 'surface-1'], ['success', 'surface-1'], ['ai', 'surface-1'],
];
/** Read the custom properties of the light block and the dark block, resolving `var(--x)` aliases as the cascade does
 * (the dark block overrides the light one on the same element, so an alias written once resolves against dark raw values). */
export function readTokens(css) {
  const strip = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const light = strip.match(/:root\s*\{([^}]+)\}/)?.[1] ?? '';
  const dark = strip.match(/:root\[data-theme="dark"\]\s*\{([^}]+)\}/)?.[1] ?? '';
  const declarations = block => Object.fromEntries([...block.matchAll(/--([\w-]+)\s*:\s*([^;]+);/g)].map(match => [match[1], match[2].trim()]));
  const settle = raw => {
    const value = name => {
      let current = raw[name];
      for (let depth = 0; current !== undefined && depth < 8; depth += 1) {
        const alias = /^var\(--([\w-]+)\)$/.exec(current);
        if (!alias) break;
        current = raw[alias[1]];
      }
      return current;
    };
    return Object.fromEntries(Object.keys(raw).map(name => [name, value(name)]));
  };
  return { light: settle(declarations(light)), dark: settle({ ...declarations(light), ...declarations(dark) }), lightBlock: light };
}
export const weights = /^(?:400|550|600|650|var\(--weight-(?:regular|medium|strong|title)\))$/;
export function checkTokens(css) {
  const errors = [];
  const sizes = [...css.matchAll(/(--text-[\w-]+)\s*:/g)].map(match => match[1]);
  if (new Set(sizes).size !== 5) errors.push('tokens: exactly five text sizes required');
  const themes = readTokens(css);
  for (const theme of ['light', 'dark']) {
    const tokens = themes[theme];
    const card = parseColour(tokens['surface-1']);
    for (const [list, minimum] of [[textPairs, 4.5], [nonTextPairs, 3]]) {
      for (const [fg, bg] of list) {
        const front = parseColour(tokens[fg]), back = parseColour(tokens[bg]);
        const ratio = front && back && card ? contrast(over(front, over(back, card)), over(back, card)) : 0;
        if (ratio < minimum) errors.push(`${theme}: ${fg}/${bg} contrast ${ratio.toFixed(2)} < ${minimum}`);
      }
    }
  }
  const strip = css.replace(/\/\*[\s\S]*?\*\//g, '');
  if (!/::placeholder\s*\{[^}]*color:\s*var\(--(?:subtle-foreground|muted-foreground|foreground)\)/.test(strip)) errors.push('index.css: placeholder text must use --subtle-foreground, --muted-foreground or --foreground');
  // A2: a type size in a declaration is a token; weights are the kit's four (400 body, 550 labels, 600 strong, 650 titles).
  if ([...strip.matchAll(/font-size\s*:\s*([^;}]+)/g)].some(match => !/^var\(--text-(?:xs|sm|md|lg|xl)\)$/.test(match[1].trim()))) errors.push('index.css: text size outside scale');
  if ([...strip.matchAll(/font-weight\s*:\s*([^;}]+)/g)].some(match => !weights.test(match[1].trim()))) errors.push('index.css: font weight outside 400/550/600/650');
  return errors;
}
/** A6: the brand name has one source (`shell.brand`, both languages); the page title repeats it; no client string names the placeholder
 * brand or the code name "agentogami" (the public name is agentogami, ; the host-pinned  notice says it too, so it is not exempt). */
export function checkBrand(root) {
  const errors = [];
  const messages = resolve(root, 'src/i18n/messages');
  if (!existsSync(messages)) return errors; // a disposable copy of part of the tree
  let english = '';
  for (const file of readdirSync(messages).filter(name => name.endsWith('.json'))) {
    const data = JSON.parse(readFileSync(resolve(messages, file), 'utf8'));
    for (const [key, value] of Object.entries(data)) {
      if (typeof value !== 'string') continue;
      if (/fable/i.test(value)) errors.push(`${file}: ${key} names the placeholder brand`);
      if (/agentogami[-_]ui\b|@agentogami\//i.test(value)) errors.push(`${file}: ${key} shows the package code name`);
    }
    if (file === 'shell.en.json') english = data['shell.brand'] ?? '';
    if (file === 'shell.fa.json' && !data['shell.brand']) errors.push('shell.fa.json: shell.brand missing');
  }
  if (!english) errors.push('shell.en.json: shell.brand missing');
  const html = existsSync(resolve(root, 'index.html')) ? readFileSync(resolve(root, 'index.html'), 'utf8') : '';
  if (html && english && !html.includes(`<title>${english}</title>`)) errors.push(`index.html: title must be the brand "${english}"`);
  const app = existsSync(resolve(root, 'src/App.tsx')) ? readFileSync(resolve(root, 'src/App.tsx'), 'utf8') : "t('shell.brand')";
  if (!app.includes("t('shell.brand')") || /fable/i.test(app)) errors.push('App.tsx: the brand must come from shell.brand');
  return errors;
}
/** The Studio's stylesheet as the browser gets it: the shared brand package's tokens (packages/brand/tokens.css, imported at the top of
 * index.css) followed by index.css. `root` is the Studio folder (ui/); the brand package sits beside it, as in the repo. */
export function studioCss(root = resolve(import.meta.dirname, '..')) {
  const tokens = resolve(root, '../packages/brand/tokens.css');
  return (existsSync(tokens) ? readFileSync(tokens, 'utf8') + '\n' : '') + readFileSync(resolve(root, 'src/index.css'), 'utf8');
}
export function checkDesignSystem(root = resolve(import.meta.dirname, '..')) {
  const errors = [];
  const src = resolve(root, 'src');
  // packages/brand/ is the owner's brand kit (brand.md 1, 15), shared with the site: no raw colour (§14) outside its tokens.css, but its
  // inline sizes, wordmark tracking and motion CSS follow the kit, so only the colour rule applies there.
  const brand = resolve(root, '../packages/brand');
  for (const file of existsSync(brand) ? files(brand).filter(file => /\.(?:tsx?|css)$/.test(file)) : []) {
    const name = 'packages/brand/' + relative(brand, file).replaceAll('\\', '/');
    if (name === 'packages/brand/tokens.css') continue;
    const clean = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    if (rawColor.test(clean)) errors.push(name + ': raw colour outside tokens');
  }
  for (const file of files(src).filter(file => /\.(?:tsx?|css)$/.test(file))) {
    const name = relative(src, file).replaceAll('\\', '/');
    if (name === 'index.css' || legacyFiles.has(name)) continue;
    const source = readFileSync(file, 'utf8');
    // A @font-face block's `font-weight: 100 900` is the font file's range (a descriptor), not a text weight.
    const clean = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/@font-face\s*\{[^}]*\}/g, '');
    if (rawColor.test(clean)) errors.push(name + ': raw colour outside tokens');
    // A3: no tracked or capitalised mono labels, and the weight pair is 400/600 (font-semibold) everywhere, not only in index.css.
    if (/(?<![\w-])(?:uppercase|lowercase|capitalize|tracking-[\w[\].]+)(?![\w-])/.test(clean) || /text-transform\s*:\s*(?:uppercase|capitalize)|letter-spacing\s*:\s*(?!normal)/.test(clean))
      errors.push(name + ': tracked or capitalised label');
    if (/(?<![\w-])font-(?:thin|extralight|light|medium|bold|extrabold|black)(?![\w-])/.test(clean)
      || [...clean.matchAll(/font-weight\s*:\s*([^;}]+)/g)].some(match => !weights.test(match[1].trim())))
      errors.push(name + ': font weight outside 400/550/600/650');
    if ([...clean.matchAll(/font-size\s*:\s*([^;}]+)/g)].some(match => !/^var\(--text-(?:xs|sm|md|lg|xl)\)$/.test(match[1].trim()))
      || /text-\[(?:\d|\.)/.test(clean) || /(?<![\w-])text-(?:xs|sm|base|lg|xl|\dxl)\b/.test(clean)) errors.push(name + ': text size outside scale');
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    function visit(node) {
      if (ts.isJsxAttribute(node) && node.name.getText(tree) === 'style') errors.push(name + ': inline style');
      if (ts.isJsxText(node) || (ts.isStringLiteral(node) && ts.isJsxAttribute(node.parent))) {
        const text = node.getText(tree);
        if (forbiddenWords.some(word => text.toLowerCase().includes(word.toLowerCase()))) errors.push(name + ': wording needs plain words');
      }
      ts.forEachChild(node, visit);
    }
    visit(tree);
  }
  errors.push(...checkTokens(studioCss(root)));
  errors.push(...checkBrand(root));
  return errors;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const errors = checkDesignSystem(process.argv[2]);
  if (errors.length) { console.error(errors.join('\n')); process.exitCode = 1; }
  else console.log('T05.23a: style, five-size scale, plain words and both-theme contrast pass (Indigo tokens)');
}
