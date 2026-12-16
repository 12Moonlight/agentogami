# Documentation website

The website at <https://agentogami.github.io/agentogami/>, built with [Astro Starlight](https://starlight.astro.build).

The Markdown files in [`docs/`](../docs) are the only source. This folder holds the site around them: the home page, the
look, and a script that copies the docs in on every run. Edit the pages in `docs/`, not here.

## Run it

You need Node.js 22.23 or newer.

```bash
cd docs-site
npm ci
npm run dev       # http://127.0.0.1:4321/agentogami/
npm run build     # writes dist/ and checks every internal link
```

`npm run build` fails if a page links to a page, file or heading that does not exist.

## How the pages get here

`scripts/sync-docs.mjs` runs before `dev` and `build`. It:

- copies `docs/*.md`, `CONTRIBUTING.md`, `CHANGELOG.md` and `SECURITY.md` into `src/content/docs/`, with the title from
  the first `# Heading` and the description from the first paragraph;
- rewrites links between docs to site links, and links to other files of the repository to GitHub;
- turns GitHub callouts (`> [!NOTE]`, `> [!WARNING]` and the others) into Starlight asides;
- copies the images it needs from `docs/assets/`;
- builds the sidebar from the groups (`## Start here`, `## Run it` and so on) in `docs/README.md`.

What it writes is ignored by git. A new page in `docs/` needs a row in `docs/README.md`, or the sync stops and says so.

The home page, `src/content/docs/index.mdx`, is the one page written here. Its hero picture (paper cranes rising from an open book, played once when the page opens) is built by `src/cranes.ts`, added to the page in `src/routeData.ts` and styled in `src/styles/custom.css`.

## Publishing

`.github/workflows/docs-site.yml` builds the site on every pull request that touches the docs, and publishes it to GitHub
Pages on a push to `main`. Pages must be switched on once, with **Settings → Pages → Source: GitHub Actions**.

## Moving to a custom domain

The address is one line, `DOCS_URL` in [`site.config.mjs`](site.config.mjs). To serve the site at, for example,
`https://docs.agentogami.com/`:

1. Set `DOCS_URL = 'https://docs.agentogami.com/'`. Links and the base path follow.
2. Add the domain under **Settings → Pages → Custom domain**, and its DNS record.
3. Update the "Docs" link in the main README.
