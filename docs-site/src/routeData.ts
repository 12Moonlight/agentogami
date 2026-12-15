import { defineRouteMiddleware } from '@astrojs/starlight/route-data';

// The home page's hero buttons are written as site paths ("/quickstart/"). Starlight uses them as they are, so the
// site's base path is added here: moving the site (site.config.mjs) then needs no change to the page.
export const onRequest = defineRouteMiddleware((context) => {
  const hero = context.locals.starlightRoute.entry.data.hero;
  const base = import.meta.env.BASE_URL.replace(/\/$/, '');
  for (const action of hero?.actions ?? []) {
    if (action.link.startsWith('/') && !action.link.startsWith(`${base}/`)) action.link = base + action.link;
  }
});
