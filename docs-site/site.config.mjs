// Where the documentation site is served. This one value sets Astro's `site` and `base`, the links the sync script
// writes and the home page's buttons. To move to a custom domain, change it to e.g. 'https://docs.agentogami.com/'.
export const DOCS_URL = 'https://agentogami.github.io/agentogami/';

// The repository the pages link to for source files that are not documentation pages.
export const REPO_URL = 'https://github.com/agentogami/agentogami';
export const REPO_BRANCH = 'main';

const url = new URL(DOCS_URL);
export const SITE = url.origin;
export const BASE = url.pathname.endsWith('/') ? url.pathname : `${url.pathname}/`;
