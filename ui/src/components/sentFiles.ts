/** The names shown under a message sent on the try-out page: the attached files it carried (the ones the host had taken, `catalog`), by
 * the name the host kept, in the order they were attached, at most `MAX_SHOWN` (the public chat page shows at most as many). */
export const MAX_SHOWN = 8;

export function sentFileNames(entries: ReadonlyArray<{ id: string; name: string; catalog?: { name?: string } }>, ids: readonly string[]): string[] {
  return entries.filter(entry => entry.catalog && ids.includes(entry.id))
    .map(entry => typeof entry.catalog?.name === 'string' && entry.catalog.name ? entry.catalog.name : entry.name).slice(0, MAX_SHOWN);
}
