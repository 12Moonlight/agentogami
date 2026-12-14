import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiFixError, getApiAuthRevision, subscribe } from '../../api/client';
import { clickDeliver, decideSpec, readReview, type ReviewCard } from '../../api/designerFlowClient';
import { startLive, type LiveView } from '../../api/goLiveClient';
import { useApiAuthRevision } from '../../hooks/useApiAuthRevision';
import { useAfterBuildDecision } from '../../hooks/afterBuildDecision';
import { useText } from '../../i18n';
import { useHostText } from '../hostPhrases';
import { useLiveView } from '../LivePanel';
import { liveErrorLine } from '../liveErrorLine';
import { reviewInterval } from '../StatusStrip';
import { useTurnStore } from '../../store/turnFacts';

/** True inside the agent page, whose header holds the page's one primary go-live control: the Go live card there keeps the same
 * action as a secondary button, so two primaries never ask for the same click. */
export const GoLiveInHeader = createContext(false);
export const useGoLiveInHeader = () => useContext(GoLiveInHeader);

/** The Go live click and Start again, shared by the Go live card and the agent page header's menu: one action, the same requests.
 * The person's one click records their approval of exactly the version shown when it is not approved yet, then their Go live on the
 * same hash, each through its own host route (invariants 1, 3 and 6). If the version changed meanwhile, the host refuses the old hash
 * (409) and the review is read again. The public link notice's digest goes with the click only when the caller shows its sentence
 * (`linkNotice`, the same rule for both): for a newer version of an agent already live there is none. Nothing here posts by itself.
 *
 * `follow`: this reader also follows the host's events and a build decision (the card does; a second reader shares its reads). */
export function useGoLive(workspaceId: string, { follow = false, enabled = true }: { follow?: boolean; enabled?: boolean } = {}) {
  const t = useText();
  const host = useHostText();
  const revision = useApiAuthRevision();
  const cache = useQueryClient();
  const queryKey = ['designer-review', revision, workspaceId] as const;
  const review = useQuery({ queryKey, enabled, retry: false, queryFn: ({ signal }) => readReview(workspaceId, signal),
    refetchInterval: current => reviewInterval(current.state.data) });
  // The review moves on when the host says so (a report saved, the design changed, a build approved): read it again at once.
  useEffect(() => follow ? subscribe(`/api/workspaces/${encodeURIComponent(workspaceId)}/events`,
    ['agent_built', 'eval_report', 'spec_current_changed', 'status_changed', 'gate_update'], () => { void cache.invalidateQueries({ queryKey }); }) : undefined,
  [follow, cache, workspaceId, revision]);
  useAfterBuildDecision(() => { if (follow) void cache.invalidateQueries({ queryKey }); });
  const card = review.data;
  const spec = card?.spec ?? null;
  const live = useLiveView(workspaceId, spec !== null);
  const serving = live.data?.status === 'live' && !live.data.local;
  /** A newer version than the live one, ready for its click. */
  const improved = Boolean(card && spec && serving && live.data?.current === false && !card.deliver.clicked && (card.deliver.available || card.can_approve));
  // a customer agent whose link the person has not switched yet: going live turns the link on, and the click is the consent to the sentence shown
  const linkNotice = !improved && live.data?.configured && live.data.audience !== 'internal' ? live.data.public_link_notice ?? null : null;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const inFlight = useRef(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const publishTurn = useTurnStore(state => state.publish);

  /** The person's one click on the version shown (`card`, as read for this render). */
  async function goLive(current: ReviewCard | undefined = card) {
    const shownHash = current?.spec?.spec_hash;
    if (!current || !shownHash || inFlight.current) return;
    const started = getApiAuthRevision();
    inFlight.current = true; setBusy(true); setError('');
    try {
      let next = current;
      if (!next.approval.approved) {
        next = await decideSpec(workspaceId, shownHash, 'confirm');
        if (alive.current && started === getApiAuthRevision()) cache.setQueryData(queryKey, next);
        if (next.spec?.spec_hash !== shownHash) { setError(t('card.golive.changed')); return; }
      }
      if (!next.deliver.available) { setError(next.deliver.reasons.map(host.phrase).join(' ') || t('card.golive.notReady')); return; }
      next = await clickDeliver(workspaceId, shownHash, linkNotice);
      if (alive.current && started === getApiAuthRevision()) cache.setQueryData(queryKey, next);
      if (next.deliver.clicked) publishTurn(workspaceId, { deliveredAt: Date.now() });
      void cache.invalidateQueries({ queryKey: ['golive', revision, workspaceId] });
    } catch (reason) {
      if (!alive.current || started !== getApiAuthRevision()) return;
      setError(reason instanceof ApiFixError && reason.status === 409 ? t('card.golive.changed') : liveErrorLine(reason, t('review.error.confirm')));
      void cache.invalidateQueries({ queryKey });
    } finally { inFlight.current = false; if (alive.current) setBusy(false); }
  }
  /** Start again: a failed or stopped live agent, started on the origins it had. */
  async function restart(view: LiveView) {
    if (inFlight.current) return;
    const started = getApiAuthRevision();
    inFlight.current = true; setBusy(true); setError('');
    try {
      const next = await startLive(workspaceId, view.allowed_origins);
      if (alive.current && started === getApiAuthRevision()) cache.setQueryData(['golive', revision, workspaceId], next);
    } catch (reason) {
      if (!alive.current || started !== getApiAuthRevision()) return;
      setError(liveErrorLine(reason, t('live.error')));
      void cache.invalidateQueries({ queryKey: ['golive', revision, workspaceId] });
    } finally { inFlight.current = false; if (alive.current) setBusy(false); }
  }
  return { review, card, spec, live, serving, improved, linkNotice, busy, error, goLive, restart };
}
