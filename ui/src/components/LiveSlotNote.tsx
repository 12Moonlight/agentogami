import { Link } from 'react-router-dom';
import { shownAgentName } from '../hooks/agentName';
import { useAuth } from '../hooks/useAuth';
import type { LiveSlot } from '../hooks/useLiveSlot';
import { useText } from '../i18n';
import { useNumber } from './hostPhrases';
import '../chat/bidi.css';

/** Said in place of Go live (or Start again) when the plan's live agents are all in use by the account's other agents: which agent holds
 * the slot, and the two ways forward, each the person's own next click. "Stop <name>" opens that agent's Use your agent page with its Stop
 * confirmation asked (nothing is stopped from here); "See plans" opens the plans (not for a builder: plans are the owner's). */
export function LiveSlotNote({ slot, onLeave }: { slot: LiveSlot; onLeave?: () => void }) {
  const t = useText();
  const num = useNumber();
  const builder = useAuth().builder;
  const names = slot.holders.map(holder => shownAgentName(holder.name, t));
  const limit = slot.limit ?? 0;
  const sentence = limit === 0 ? t('golive.slot.none')
    : names.length === 1 ? t('golive.slot.fullOne', { n: num(limit), name: names[0] })
    : t('golive.slot.full', { n: num(limit), names: names.join(', ') });
  return <div className="live-slot-note" data-slot="full">
    <p role="status" dir="auto" className="bidi-auto">{sentence}</p>
    <p dir="auto" className="bidi-auto talk-card-meta">{t('golive.slot.how')}</p>
    <div className="talk-card-actions">
      {slot.holders.slice(0, 3).map((holder, index) => <Link key={holder.workspace_id} className="ui-button ui-button--secondary"
        to={`/workspaces/${encodeURIComponent(holder.workspace_id)}/agent/use?stop=1`} onClick={onLeave}>
        <bdi>{t('golive.slot.stop', { name: names[index] })}</bdi></Link>)}
      {!builder && <Link className="ui-button ui-button--quiet" to="/settings/billing" onClick={onLeave}>{t('golive.slot.plans')}</Link>}
    </div>
  </div>;
}
