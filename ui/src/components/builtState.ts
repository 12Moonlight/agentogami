import { testOf, type ReviewCard } from '../api/designerFlowClient';
import type { MessageKey } from '../i18n';

/** Go live after build (owner, 2026-11-27): a built agent can be used and put live by the client at once; the final test runs beside it
 * and is information only. What the panel and the header say of a built agent, from the review card alone:
 * `improving` while the designer prepares a new version (the design or the build is out of date), else the test's own state, with
 * `none` (no test of this build yet) read as `untested` once the designer is not working, and as `finishing` while it is working or not
 * known: a first build does not start a test by itself, so the card never says one is running unless the host's own state says so. */
export type BuiltState = 'testing' | 'issues' | 'passed' | 'improving' | 'not_run' | 'untested' | 'finishing';

export function builtState(card: ReviewCard, designerWorking: boolean | null = null): BuiltState {
  // the designer works on the built version by itself now (the host's run rows, `improving`)
  if (card.improving) return 'improving';
  if (card.phases.some(item => (item.phase === 'design' || item.phase === 'build') && item.status === 'out_of_date')) return 'improving';
  const { state } = testOf(card);
  // No test state yet. A running test has its own state (`running`), so nothing is being tested here. While the designer is working (or
  // its state is not known: an older host, a read not answered yet) only the build is known: it is finishing its turn. Once it waits for
  // the person or has finished with none, nothing is being tested: said as it is.
  if (state === 'none') return designerWorking === false ? 'untested' : 'finishing';
  return state === 'running' ? 'testing' : state;
}

/** The one badge family wherever the agent's status is shown: "Built", "Built · being tested", "Built · improving" (and "Live"). The
 * brain at work (testing, improving) is iris; a finished test, whatever it found, is a neutral fact, never an alarm. */
export function builtBadge(state: BuiltState, numbered: boolean): { key: MessageKey; tone: 'ai' | 'neutral' } {
  if (state === 'testing') return { key: numbered ? 'agent.status.builtTestingN' : 'agent.status.builtTesting', tone: 'ai' };
  if (state === 'improving') return { key: numbered ? 'agent.status.builtImprovingN' : 'agent.status.builtImproving', tone: 'ai' };
  return { key: numbered ? 'agent.status.builtN' : 'agent.status.built', tone: 'neutral' };
}
