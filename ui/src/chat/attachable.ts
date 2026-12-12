import type { ChatFiles } from './api';

/** The documents this visitor may attach, or null when the page offers no paperclip. An agent that takes files only from signed-in
 * visitors (`who: 'signed_in'`) offers it to a visitor the client's server signed, or a team member (`known`), never to an anonymous
 * one: the host would refuse their file anyway (hosts/widget_uploads.py `may_upload`), which stays the rule. */
export function attachableFiles(files: ChatFiles | null | undefined, known: boolean): ChatFiles | null {
  if (!files) return null;
  return files.who === 'anyone' || known ? files : null;
}
