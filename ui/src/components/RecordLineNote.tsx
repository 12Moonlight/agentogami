import { Check } from 'lucide-react';
import type { RecordLine } from '../api/designerClient';
import { useLanguage, useText, type MessageKey } from '../i18n';

/** Studio redesign slice 6: one record line in the conversation, made by the host from its own records (the person's Go live, a
 * switch, Stop, Start again, going back to a version, a reading of pages or a document, a finished self-test) and never from anyone's
 * words. A quiet line with a tick, in the neutral text colour: a platform fact, not the designer's voice (iris) and not something to
 * act on (teal). */
export function RecordLineNote({ line }: { line: RecordLine }) {
  const t = useText();
  const { language } = useLanguage();
  const reading = line.kind === 'pages_read' || line.kind === 'document_read';
  // a finished self-test: the engine's own counts, or no counts when no question was graded (never "0 of N passed")
  const words = line.kind === 'self_test'
    ? line.count !== null && line.of !== null ? t('record.self_testOf', { n: line.count, of: line.of }) : t('record.self_test')
    : t((reading || line.version === null ? `record.${line.kind}` : `record.${line.kind}N`) as MessageKey,
      { n: reading ? line.count ?? 0 : line.version ?? 0 });
  const when = new Date(line.at);
  return <p className="studio-record" role="note" aria-label={`${t('record.label')}: ${words}`}>
    <Check aria-hidden="true" strokeWidth={1.75} className="studio-record-tick" />
    <span>{words}</span>
    {!Number.isNaN(when.getTime()) && <time dateTime={line.at} className="nums">{when.toLocaleString(language === 'en' ? undefined : language, { dateStyle: 'medium', timeStyle: 'short' })}</time>}
  </p>;
}
