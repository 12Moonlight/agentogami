/** Studio redesign slice 5 (plan 2026-11-29, section 1): an agent has four destinations, Talk, Use your agent, Conversations and Settings, and one
 * Advanced link at the bottom of Settings that opens everything technical, for everyone. Every older address still opens the place its
 * content went to, with its query kept. Talk keeps the conversation's address, `/agent/design` (the designer's texts, the brain's
 * links and every saved bookmark point there); `/agent/talk` opens it too.
 * Self-contained (no imports) so the node test compiles it alone (scripts/agent-destinations.test.mjs). */

/** The destinations by their address segment, in the order of an agent's life: Talk (`design`, where it is made), Use your agent (`use`,
 * every way to reach it once live), its conversations, then Settings. */
export const TABS = ['design', 'use', 'conversations', 'settings'] as const;
export const TAB_WORDS: Record<(typeof TABS)[number], string> = { design: 'tab.talk', conversations: 'tab.conversations', use: 'tab.use', settings: 'tab.settings' };
export type Tab = (typeof TABS)[number];
/** Advanced's sections, in their menu order, with their English names. The menu and the section titles read in the person's
 * language; the bodies of Files and Activity stay English and left to right (05.57), the others read in the person's language. */
export const ADVANCED = [['build', 'Build record'], ['tests', 'Tests'], ['tools', 'Tools'], ['files', 'Files'], ['checks', 'Checks'],
  ['activity', 'Activity'], ['developers', 'For developers'], ['webhooks', 'Webhooks'], ['feedback', 'Feedback settings'], ['key', 'Manual key']] as const;
export type Section = (typeof ADVANCED)[number][0];
export const ENGLISH_SECTIONS: readonly Section[] = ['files', 'activity'];

/** Where an older tab's content lives now. */
const MOVED: Record<string, string> = {
  talk: 'design', studio: 'design',
  numbers: 'conversations',
  live: 'use', knowledge: 'settings', versions: 'settings', documents: 'settings', connections: 'settings', changes: 'settings',
  quality: 'advanced/tests', evaluation: 'advanced/tests', improve: 'advanced/tests',
  tools: 'advanced/tools', files: 'advanced/files', checks: 'advanced/checks', activity: 'advanced/activity',
};

/** `try` is the try console's own page: not a tab, opened from the try card in Talk, where a long try has the whole window. */
export type Destination = { kind: 'tab'; tab: Tab } | { kind: 'try' } | { kind: 'advanced'; section: Section } | { kind: 'redirect'; to: string };

const isTab = (value: string): value is Tab => (TABS as readonly string[]).includes(value);
const isSection = (value: string): value is Section => ADVANCED.some(([key]) => key === value);

/** The destination an address names: `tab` is the segment after `/agent/`, `section` the one after `/agent/advanced/`. An unknown
 * address opens Talk (never an error page). `to` is relative to `/workspaces/<id>/agent/`. */
export function destinationOf(tab: string, section?: string): Destination {
  if (tab === 'advanced') return section && isSection(section) ? { kind: 'advanced', section } : { kind: 'redirect', to: 'advanced/build' };
  if (isTab(tab)) return { kind: 'tab', tab };
  if (tab === 'try') return { kind: 'try' };
  return { kind: 'redirect', to: MOVED[tab] ?? 'design' };
}

/** The query an older address carried, for its new place: a bare `run` is the agent's own run on the old Try address and the designer's
 * run everywhere else; the two cursors never mix. */
export function movedSearch(tab: string, search: string): string {
  const params = new URLSearchParams(search);
  if (params.has('run')) {
    const name = tab === 'try' ? 'try_run' : 'brain_run';
    if (!params.has(name)) params.set(name, params.get('run')!);
    params.delete('run');
  }
  const text = params.toString();
  return text ? `?${text}` : '';
}
