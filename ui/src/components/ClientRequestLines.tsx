import { useText, type MessageKey } from '../i18n';
import { withParts } from './ui/withParts';
import '../chat/bidi.css';
import './ClientRequestLines.css';

/** a request in the client's own words that a self-test case did not pass. Review 1 (M2): the quote is where the case came
 * from and the question is our reading of it, so both are shown and the reading is named as ours; what happened is said per case
 * (did not pass, could not tell, could not run, not graded), never "your words are not met" for a case that was not judged. */
export type ClientRequestItem = {
  readonly id: string;
  readonly quote?: string | null;
  readonly question: string;
  readonly outcome?: 'failed' | 'undecided' | 'untested' | 'not_graded';
  /** the check that held it back, and whether it is the check of the request itself (a test from before  is decided
   * by every check it has, so its failing one may be another). */
  readonly criterion?: string | null;
  readonly requestOwn?: boolean;
};

const outcomeKey: Record<NonNullable<ClientRequestItem['outcome']>, MessageKey> = {
  failed: 'request.outcome.failed', undecided: 'request.outcome.undecided', untested: 'request.outcome.untested',
  not_graded: 'request.outcome.notGraded',
};

export function ClientRequestLines({ items, accepted, className }: { items: readonly ClientRequestItem[]; accepted: boolean; className: string }) {
  const t = useText();
  if (items.length === 0) return null;
  // The quote marks belong to the sentence's own direction; the client's words are set apart inside them, so a Latin quote in a Persian
  // sentence (or the other way round) keeps its marks on the right sides.
  const said = (text: string) => <q><bdi>{text}</bdi></q>;
  return <ul className={className} aria-label="Your own requests not shown to work">{items.map(item =>
    <li key={item.id}>
      {item.quote ? withParts(t('request.read'), { quote: said(item.quote), question: said(item.question) })
        : withParts(t('request.readNoQuote'), { question: said(item.question) })}{' '}
      {t(outcomeKey[item.outcome ?? 'failed'])}
      {/* the check is the platform's or the writer's sentence, often in another language than the page: its own line, its own direction */}
      {item.criterion && <>{' '}{withParts(t(item.requestOwn ? 'request.criterion.own' : 'request.criterion.other'),
        { criterion: <q className="request-check bidi-auto" dir="auto">{item.criterion}</q> })}</>}{accepted && <>{' '}{t('request.accepted')}</>}
    </li>)}</ul>;
}
