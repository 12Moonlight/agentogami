// @ts-check
import fs from 'node:fs';
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import { SITE, BASE, REPO_URL } from './site.config.mjs';

const sidebarFile = new URL('./src/generated/sidebar.json', import.meta.url);
if (!fs.existsSync(sidebarFile)) throw new Error('Run `npm run sync` first (npm run dev and npm run build do it).');

export default defineConfig({
  site: SITE,
  base: BASE,
  trailingSlash: 'always',
  integrations: [
    starlight({
      title: 'Agentogami documentation',
      description: 'Run, use, extend and understand Agentogami: an AI engineer that designs, tests and ships governed AI agents.',
      logo: {
        light: './src/assets/synced/lockup-light.svg',
        dark: './src/assets/synced/lockup-dark.svg',
        alt: 'Agentogami',
        replacesTitle: true,
      },
      favicon: '/favicon.svg',
      social: [{ icon: 'github', label: 'GitHub', href: REPO_URL }],
      customCss: ['@fontsource-variable/inter', './src/styles/custom.css'],
      sidebar: JSON.parse(fs.readFileSync(sidebarFile, 'utf8')),
      routeMiddleware: './src/routeData.ts',
      lastUpdated: false,
      pagination: true,
    }),
  ],
});
