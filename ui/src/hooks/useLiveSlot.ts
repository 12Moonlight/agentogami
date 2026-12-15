import { useQuery } from '@tanstack/react-query';
import { billingClient } from '../api/billingClient';
import { homeClient } from '../api/homeClient';
import { useApiAuthRevision } from './useApiAuthRevision';
import { useAuth } from './useAuth';
import { useBillingOn } from './useBilling';
import { allowedOf, slotOf, type LiveSlot } from './liveSlot';

export type { LiveSlot } from './liveSlot';

/** Whether `workspaceId` can be put live on the account's free live slots, from the host's own Go live check (`GET
 * /api/billing/live-slots`, `{"allowed": <int> | null}`) and the Agents list (`GET /api/home`, which agents are live). Never the billing
 * status's plan features: an account the host never gates, or a test-mode host, would read a limit the host does not apply. It only warns
 * before the click: the host still decides, and billing off, a 404, a refusal (a builder's 403), an error or `null` is never "full". */
export function useLiveSlot(workspaceId: string): LiveSlot {
  const revision = useApiAuthRevision();
  const { signedIn, member } = useAuth();
  const on = useBillingOn();
  const slots = useQuery({ queryKey: ['billing', 'live-slots', revision], enabled: on && signedIn && !member, retry: false, staleTime: 15_000,
    queryFn: ({ signal }) => billingClient.liveSlots(signal) });
  const allowed = slots.isSuccess ? allowedOf(slots.data) : null;
  const home = useQuery({ queryKey: ['agent-home', revision], retry: false, enabled: allowed !== null, queryFn: ({ signal }) => homeClient.read(signal) });
  return slotOf(workspaceId, allowed, home.data?.agents);
}
