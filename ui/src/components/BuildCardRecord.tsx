import type { BuildRecord } from '../api/designerClient';
import { useLanguage, useScopeAttributes, useText } from '../i18n';
import { Card } from './ui/primitives';
import { shownConnections } from './connectionNames';
import '../chat/bidi.css';

/** P59: a build card the client decided (approved or declined), kept in the conversation as a read-only record of what the card
 * showed and the decision. It uses the live card's words (`buildcard.*`, and the decision line the approval shows) and has no
 * control; the card the client sees while the approval is pending is the live one, not this record. `decisionShown` is false only
 * while the live turn on screen still shows its own acknowledged line for this decision (which holds keyboard focus, D12): the
 * record then keeps its facts and does not say the decision a second time. The self-test's spending ceiling is not among the facts: the
 * live card keeps it folded in its self-test details, beside what a test usually costs, and a bare ceiling read as a price (walk of
 * 2026-12-14, "Self-test spending limit USD 34.11"). */
export function BuildCardRecord({ record, decisionShown = true }: { record: BuildRecord; decisionShown?: boolean }) {
  const t = useText();
  const scope = useScopeAttributes();
  const { language } = useLanguage();
  const label = t('approval.build.label');
  const decision = record.decision === 'approved' ? t('approval.decision.build', { label }) : t('approval.decision.deny', { label });
  const names = (values: string[]) => values.length > 0 ? values.join(', ') : t('buildcard.none');
  return <Card className="build-card-record" aria-label={t('buildcard.title')} {...scope}>
    {decisionShown && <p dir="auto">{decision}</p>}
    <dl className="build-card-facts">
      {record.purpose && <><dt>{t('buildcard.purpose')}</dt><dd dir="auto">{record.purpose}</dd></>}
      <dt>{t('buildcard.knowledge')}</dt><dd dir="auto">{names(record.knowledgeSources)}</dd>
      <dt>{t('buildcard.connections')}</dt><dd dir="auto">{names(shownConnections(record.connections, t('buildcard.madeTool')))}</dd>
      {record.perRunCap && <><dt>{t('buildcard.perRun')}</dt><dd>{record.perRunCap}</dd></>}
      {record.perDayCap && <><dt>{t('buildcard.perDay')}</dt><dd>{record.perDayCap}</dd></>}
    </dl>
    {record.decidedAt && <time dateTime={record.decidedAt}>{new Date(record.decidedAt).toLocaleString(language === 'en' ? undefined : language)}</time>}
  </Card>;
}
