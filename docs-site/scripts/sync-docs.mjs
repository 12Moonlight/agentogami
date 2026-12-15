// Copies the documentation into the site. The Markdown under ../docs (and CONTRIBUTING, CHANGELOG and SECURITY at the
// repository root) stays the only source: this script writes the Starlight pages from it on every dev and build run, and
// what it writes is git-ignored. It adds front matter, rewrites links between docs to site links and links to other
// repository files to GitHub, turns GitHub callouts into Starlight asides, copies the images the pages and the site use,
// and builds the sidebar from the groups in docs/README.md.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BASE, REPO_URL, REPO_BRANCH } from '../site.config.mjs';

const SITE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = path.resolve(SITE_DIR, '..');
const CONTENT = path.join(SITE_DIR, 'src/content/docs');
const SYNCED_ASSETS = path.join(SITE_DIR, 'src/assets/synced');
const GENERATED = path.join(SITE_DIR, 'src/generated');

// repository path -> site slug ('' is the site's home page, which replaces docs/README.md)
const ROOT_PAGES = { 'CONTRIBUTING.md': 'contributing', 'CHANGELOG.md': 'changelog', 'SECURITY.md': 'security' };
const PROJECT_GROUP = [
  { label: 'Contributing', slug: 'contributing' },
  { label: 'Changelog', slug: 'changelog' },
  { label: 'Security', slug: 'security' },
];
// Files the site itself uses (logo, favicon, home page screenshots), copied from docs/assets.
const SITE_ASSETS = [
  'lockup-light.svg',
  'lockup-dark.svg',
  'screenshots/studio-designer.png',
  'screenshots/studio-use-your-agent.png',
  'screenshots/public-chat.png',
];
const CALLOUTS = { NOTE: 'note', TIP: 'tip', IMPORTANT: 'note', WARNING: 'caution', CAUTION: 'danger' };

const posix = (p) => p.split(path.sep).join('/');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');

function pages() {
  const map = new Map([['docs/README.md', '']]);
  for (const name of fs.readdirSync(path.join(ROOT, 'docs')).sort()) {
    if (name.endsWith('.md') && name !== 'README.md') map.set(`docs/${name}`, name.slice(0, -3).toLowerCase());
  }
  for (const [rel, slug] of Object.entries(ROOT_PAGES)) if (fs.existsSync(path.join(ROOT, rel))) map.set(rel, slug);
  return map;
}

const siteLink = (slug) => (slug ? `${BASE}${slug}/` : BASE);

function githubLink(rel) {
  const kind = fs.statSync(path.join(ROOT, rel)).isDirectory() ? 'tree' : 'blob';
  return `${REPO_URL}/${kind}/${REPO_BRANCH}/${rel.replace(/\/$/, '')}`;
}

// Rewrite one relative link target of the file at `from` (repository path). External links and pure anchors are kept.
function rewriteTarget(target, from, map, problems) {
  if (/^(?:[a-z][a-z0-9+.-]*:|#|\/\/)/i.test(target)) return target;
  const [pathPart, hash = ''] = target.split('#');
  const rel = posix(path.normalize(path.join(path.dirname(from), decodeURIComponent(pathPart))));
  const anchor = hash ? `#${hash}` : '';
  if (map.has(rel)) return siteLink(map.get(rel)) + anchor;
  if (!fs.existsSync(path.join(ROOT, rel))) {
    problems.push(`${from}: link to a missing file: ${target}`);
    return target;
  }
  if (rel.startsWith('docs/assets/') && /\.(png|jpe?g|gif|svg|webp)$/i.test(rel)) {
    const name = rel.slice('docs/assets/'.length);
    copyAsset(name);
    return `../../assets/synced/${name}`;
  }
  return githubLink(rel) + anchor;
}

function copyAsset(name) {
  const dest = path.join(SYNCED_ASSETS, name);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'docs/assets', name), dest);
}

const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function plain(md) {
  return md
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function description(body) {
  for (const block of body.split(/\n\s*\n/)) {
    const text = block.trim();
    if (!text || /^(#|```|~~~|\||[-*+] |\d+\. |>|<|---|Who this is for:)/.test(text)) continue;
    const words = plain(text);
    if (words.length <= 200) return words;
    const cut = words.slice(0, 200);
    const sentence = cut.lastIndexOf('. ');
    return sentence > 60 ? cut.slice(0, sentence + 1) : `${cut.slice(0, cut.lastIndexOf(' '))}…`;
  }
  return '';
}

// Apply `fn` to the prose of a Markdown text, leaving fenced code blocks unchanged. `onFence(lang, code)` may replace a
// fenced block.
function mapProse(text, fn, onFence) {
  const out = [];
  const fence = /^(```|~~~)([^\n]*)\n([\s\S]*?)^\1[ \t]*$/gm;
  let last = 0;
  for (const m of text.matchAll(fence)) {
    out.push(fn(text.slice(last, m.index)));
    out.push(onFence(m[2].trim(), m[0], m[3]));
    last = m.index + m[0].length;
  }
  out.push(fn(text.slice(last)));
  return out.join('');
}

function convertCallouts(prose) {
  return prose.replace(/^> \[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*\n((?:>.*\n?)*)/gm, (_, kind, rest) => {
    const inner = rest.replace(/^> ?/gm, '').trimEnd();
    return `:::${CALLOUTS[kind]}\n${inner}\n:::\n`;
  });
}

function convert(rel, slug, map, problems) {
  const source = read(rel);
  const h1 = source.match(/^# (.+)$/m);
  if (!h1) throw new Error(`${rel}: no "# Title" line`);
  let body = source.slice(h1.index + h1[0].length).replace(/^\n+/, '');

  const fixLinks = (prose) =>
    prose
      // inline code spans are examples, not links: protect them while links are rewritten
      .split(/(`[^`\n]*`)/)
      .map((part, i) =>
        i % 2
          ? part
          : part.replace(/(\]\(\s*<?)([^)\s>]+)(>?(?:\s+"[^"]*")?\))/g, (_, a, t, b) => a + rewriteTarget(t, rel, map, problems) + b),
      )
      .join('');
  const audience = (prose) =>
    prose.replace(/^Who this is for: (.+)$/m, (_, rest) => `<p class="audience">Who this is for: ${escapeHtml(rest)}</p>`);
  const onFence = (lang, whole) => {
    if (lang !== 'mermaid') return whole;
    // GitHub draws Mermaid diagrams; the site shows the diagram's source and links to the drawn one.
    return `GitHub draws this diagram: [see it on the GitHub copy of this page](${githubLink(rel)}).\n\n${whole.replace(/^(```|~~~)mermaid/, '$1mermaid title="Diagram (Mermaid source)"')}`;
  };
  body = mapProse(body, (p) => audience(convertCallouts(fixLinks(p))), onFence);

  const front = [
    '---',
    `title: ${JSON.stringify(plain(h1[1]))}`,
    `description: ${JSON.stringify(description(body))}`,
    `editUrl: ${JSON.stringify(`${REPO_URL}/edit/${REPO_BRANCH}/${rel}`)}`,
    '---',
  ];
  fs.writeFileSync(path.join(CONTENT, `${slug}.md`), `${front.join('\n')}\n\n${body}`);
}

// The sidebar mirrors the groups of docs/README.md: each "## Group" heading with a table of page links.
function sidebar(map) {
  const groups = [];
  let current = null;
  for (const line of read('docs/README.md').split('\n')) {
    const heading = line.match(/^## (.+)$/);
    if (heading) {
      current = { label: heading[1].trim(), items: [] };
      groups.push(current);
      continue;
    }
    const row = line.match(/^\|\s*\[([^\]]+)\]\(([^)#\s]+)\)/);
    if (row && current) {
      const rel = posix(path.normalize(path.join('docs', row[2])));
      if (map.has(rel)) current.items.push({ label: row[1], slug: map.get(rel) });
    }
  }
  const result = groups.filter((g) => g.items.length);
  result.push({ label: 'Project', items: PROJECT_GROUP.filter((p) => [...map.values()].includes(p.slug)) });
  const listed = new Set(result.flatMap((g) => g.items.map((i) => i.slug)));
  const missing = [...map.values()].filter((slug) => slug && !listed.has(slug));
  if (missing.length) {
    throw new Error(`docs/README.md does not list these pages, so the site's sidebar would miss them: ${missing.join(', ')}`);
  }
  return result;
}

function main() {
  for (const dir of [SYNCED_ASSETS, GENERATED]) fs.rmSync(dir, { recursive: true, force: true });
  for (const name of fs.readdirSync(CONTENT)) if (name !== 'index.mdx') fs.rmSync(path.join(CONTENT, name), { recursive: true });
  fs.mkdirSync(GENERATED, { recursive: true });

  const map = pages();
  const problems = [];
  for (const [rel, slug] of map) if (slug) convert(rel, slug, map, problems);
  SITE_ASSETS.forEach(copyAsset);
  fs.mkdirSync(path.join(SITE_DIR, 'public'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'docs/assets/crane-light.svg'), path.join(SITE_DIR, 'public/favicon.svg'));
  fs.writeFileSync(path.join(GENERATED, 'sidebar.json'), `${JSON.stringify(sidebar(map), null, 2)}\n`);

  if (problems.length) {
    console.error(problems.join('\n'));
    process.exit(1);
  }
  console.log(`sync-docs: ${map.size - 1} pages from the repository`);
}

main();
