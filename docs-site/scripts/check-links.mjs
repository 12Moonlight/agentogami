// Checks every internal link of the built site: each href, src and srcset in dist/**/*.html that points into the site
// must name a file that was built, and a link with "#anchor" must find that id on the target page. A site path without
// the base path is an error too (it works on a custom domain and breaks on the project site, or the other way round).
// Run after `astro build`; exits 1 and lists the broken links.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BASE, SITE } from '../site.config.mjs';

const DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist');
const ATTR = /\s(href|src|srcset)="([^"]*)"/g;

function htmlFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? htmlFiles(p) : e.name.endsWith('.html') ? [p] : [];
  });
}

const idsCache = new Map();
function ids(file) {
  if (!idsCache.has(file)) {
    const html = fs.readFileSync(file, 'utf8');
    idsCache.set(file, new Set([...html.matchAll(/\sid="([^"]*)"/g)].map((m) => m[1])));
  }
  return idsCache.get(file);
}

// The built file a site URL path names, or null.
function target(urlPath) {
  const rel = decodeURIComponent(urlPath.slice(BASE.length));
  const file = path.join(DIST, rel);
  if (rel === '' || rel.endsWith('/')) return fs.existsSync(path.join(file, 'index.html')) ? path.join(file, 'index.html') : null;
  return fs.existsSync(file) && fs.statSync(file).isFile() ? file : null;
}

const broken = new Set();
let checked = 0;
const files = htmlFiles(DIST);
for (const file of files) {
  const page = path.relative(DIST, file);
  const pageUrl = new URL(`${BASE}${page.replace(/index\.html$/, '')}`, SITE);
  // A page's canonical address is not a link a reader follows (the 404 page names /404/, which is served as 404.html).
  const html = fs.readFileSync(file, 'utf8').replace(/<link rel="canonical"[^>]*>/g, '');
  for (const [, attr, value] of html.matchAll(ATTR)) {
    const refs = attr === 'srcset' ? value.split(',').map((s) => s.trim().split(/\s+/)[0]) : [value];
    for (const ref of refs) {
      if (!ref || (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(ref) && !ref.startsWith(SITE))) continue;
      const url = new URL(ref.replaceAll('&amp;', '&'), pageUrl);
      if (url.origin !== new URL(SITE).origin) continue;
      checked += 1;
      if (!url.pathname.startsWith(BASE)) {
        broken.add(`${page}: ${ref} (outside the base path ${BASE})`);
        continue;
      }
      const found = target(url.pathname);
      if (!found) broken.add(`${page}: ${ref} (no such page or file)`);
      else if (url.hash && found.endsWith('.html') && !ids(found).has(decodeURIComponent(url.hash.slice(1)))) {
        broken.add(`${page}: ${ref} (no element with id "${decodeURIComponent(url.hash.slice(1))}")`);
      }
    }
  }
}

if (broken.size) {
  console.error(`check-links: ${broken.size} broken internal links\n${[...broken].join('\n')}`);
  process.exit(1);
}
console.log(`check-links: ${checked} internal links in ${files.length} pages, none broken`);
