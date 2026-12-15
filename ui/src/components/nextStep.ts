/** The status strip's decision (Studio redesign plan 2026-11-29, section 2.2): one line that says what is happening, what exists, and the
 * one thing the person can do now. A pure function of platform facts the page already reads (the review card, the live view, the page
 * choice, the designer's run, the live inbox, the week's numbers, the sign-in and a 402); it never reads the designer's words or the host's
 * `current_phase`. The rows are a display priority, not an order anyone must follow: the first that matches is shown. There is no step
 * tracker, and nothing here asks anything of the designer.
 *
 * The strip only navigates. An action is a jump to the card that decides (the strip shows no content, so it confirms nothing: invariant
 * 3), a link to another page, or a suggestion that fills the message box (the person sends it or writes their own). No action posts.
 * Its one import (testWords.ts, itself without imports) is compiled beside it by the node test (scripts/next-step.test.mjs). */
import { stopWords, ungradedOf, ungradedWords, type Ungraded } from './testWords';

export type Target = 'build' | 'question' | 'key' | 'pages' | 'golive' | 'version' | 'trouble';
/** `failed`: the report's answers that failed (an older host: null). The rest of `of` that neither passed nor failed was not graded. */
export type TestFacts = { state: 'none' | 'running' | 'passed' | 'issues' | 'not_run'; passed: number | null; of: number | null; done: number | null; total: number | null;
  failed?: number | null;
  /** why a finished test graded nothing (the host's `test.ungraded`); absent from an older host */
  ungraded?: Ungraded | null;
  /** why the report stopped before it finished (the host's `test.stop_reason`); absent from an older host */
  stop?: string | null };
export type StripFacts = {
  signedIn: boolean;
  /** The account is out of credits: the host's start gate says so (GET /api/account/payment), or a 402 in this page did. */
  outOfCredits: boolean;
  /** With `outOfCredits`: the account has a live agent, which stopped answering visitors until credits are added. */
  liveAgents?: boolean;
  /** The designer's run on screen waits for an approval: `build` only for the build card (`brain.build_agent`, matched by its exact
   * name), `other` for any other approval or one whose tool is not known yet (proof round 1: a background task's card was not a build). */
  approval: 'build' | 'other' | null;
  /** The designer's latest turn ended with a question the person has not answered. */
  question: boolean;
  /** The name of a connection the current design uses whose key is still missing. */
  key: string | null;
  /** The page list the designer offered, with nothing read from it yet. */
  pages: { ticked: number; total: number } | null;
  /** The designer is working now: the step it is on (already in words) and the seconds since it started, when known. */
  working: { step: string | null; seconds: number | null } | null;
  /** Messages the person sent while the designer was busy, waiting to go. */
  queued: number;
  /** The person's last message did not reach the designer (the start was refused or not confirmed). */
  sendFailed: boolean;
  /** How the designer's last run ended, when it did not finish: failed, a limit, an action with an unknown outcome, or interrupted. */
  trouble: 'failed' | 'limit' | 'unknown' | 'interrupted' | null;
  /** Which limit the last run stopped at, when `trouble` is `limit` (the host's `run.limit`, one of its fixed reasons); null or absent
   * when not known (an older host): the strip then keeps its general sentence. */
  limit?: string | null;
  /** The designer has had no turn at all on this agent (a draft just created, nothing sent): the strip then says nothing of a finished
   * turn. Absent: a turn is taken to have happened, as before. */
  noTurn?: boolean;
  /** The current built version, from the review card; null before anything is built. */
  built: null | { version: number | null; approved: boolean; approvable: boolean; canGoLive: boolean; clicked: boolean; test: TestFacts;
    /** The designer works on this built version by itself now: said, so the person can wait or go live. */
    improving: boolean };
  /** The live view: what the server is doing with the agent; `off` when this server does not start agents. `stillServing` is an
   * earlier version the server still serves while the newer one starts (review F2). */
  live: null | { status: string; current: boolean; version: number | null; canStart: boolean; stillServing: number | null };
  /** This server does not start agents: Go live saves the request. */
  liveOff: boolean;
  /** People who wait for the client's team on the live agent (hand-offs and write approvals). */
  waiting: number;
  /** The live agent stopped answering today at its day spending limit (the served agent's own records, hosts/day_limit.py): the
   * limit as money and the time (HH:MM UTC) it stopped. null or absent: no stop today. */
  dayLimit?: { amount: string; at: string } | null;
  /** Unhappy answers this week: what people did (thumbs down, or "No" to "Did you get your answer?"); null when not measured. */
  unhappy: number | null;
  /** Conversations this week; null when not measured. */
  conversations: number | null;
  /** Pages and documents the designer has read for this agent; null when unknown. */
  read: number | null;
  /** where the person talks to the live agent: its team chat (a team agent), its public chat page (on), a public link the client
   * has not turned on yet, or nowhere (null: not live, or this server publishes neither). */
  talk?: 'team' | 'public' | 'public-off' | null;
  /** the public chat page's address when `talk` is `public` (the strip opens it beside Studio). */
  chatUrl?: string | null;
  /** Proof round 2, bug 4: a live team agent served before its team chat existed: one restart (the card's click) gives it one. */
  teamRestart?: boolean;
  /** The plan's live agents are all in use by the account's other agents (the billing status and the Agents list): a Go live or a
   * Start of this agent would be refused, so the strip says so instead of "Ready to go live". Absent or false: not known to be full. */
  slotFull?: boolean;
};

export type Words = { key: string; vars?: Record<string, string | number> };
export type StripAction =
  | { kind: 'jump'; target: Target; label: Words }
  | { kind: 'link'; to: 'signin' | 'billing' | 'inbox' | 'unhappy' | 'team-chat' | 'public-chat' | 'public-link'; label: Words }
  | { kind: 'fill'; text: Words; label: Words };
export type Tone = 'you' | 'working' | 'trouble' | 'live' | 'quiet';
export type StateWord = 'draft' | 'built' | 'going-live' | 'live' | 'stopped';
/** `happening` is null when there is nothing to say yet beyond the state and what exists (a draft the designer has had no turn on). */
export type NextStep = { row: number; tone: Tone; state: StateWord; happening: Words | null; exists: Words[]; action: StripAction | null };

const GOING = new Set(['starting', 'waiting', 'not_live']);
/** The limits that have a sentence of their own (`strip.trouble.limit.<name>`); any other (`depth`, a name this build does not know) keeps
 * the general `strip.trouble.limit`. */
const LIMIT_SENTENCES = new Set(['budget', 'model_requests', 'tool_calls', 'active_time', 'deadline', 'context', 'denials', 'no_progress']);
/** The facts the state word reads: the strip's, and the agents list's and Home card's from the same `GET …/next` read. */
export type StateFacts = { built: null | { clicked: boolean }; live: null | { status: string; stillServing: number | null } };
const serving = (f: StateFacts) => f.live !== null && (f.live.status === 'live' || f.live.stillServing !== null);

/** The one state word of an agent (draft, built, going live, live, stopped): the strip's, the agents list's and the Home card's. */
export function stateOf(f: StateFacts): StateWord {
  if (serving(f)) return 'live';
  if (f.built?.clicked && f.live && GOING.has(f.live.status)) return 'going-live';
  // stopped after its Go live (the owner's Stop): one state, said once, never "Built" beside "Your agent is stopped"
  if (f.built?.clicked && f.live?.status === 'stopped') return 'stopped';
  return f.built ? 'built' : 'draft';
}

/** What exists, in at most two short facts (never the designer's words). The header's Go live menu says the built version's with it. */
export function existsOf(f: StripFacts): Words[] {
  const out: Words[] = [];
  const live = serving(f);
  if (f.built && !(f.live?.status === 'live' && f.live.current)) {
    const t = f.built.test;
    out.push(f.built.version !== null ? { key: 'strip.fact.builtN', vars: { n: f.built.version } } : { key: 'strip.fact.built' });
    if (f.built.improving) out.push({ key: 'strip.fact.improving' });
    // no test set yet: once the designer waits for the person or has finished with none, it was not tested (saying "being tested" was false
    // for 25 minutes in the final pass); while it works nothing says a test runs (a first build starts none), so nothing is said of one,
    // unless a self-test reports its progress
    else if (t.state === 'none' && !f.working) out.push({ key: 'strip.fact.notTested' });
    else if (t.state === 'none' && (t.done === null || t.total === null)) { /* the designer is at work, no test is known */ }
    else if (t.state === 'running' || t.state === 'none') out.push(t.done !== null && t.total !== null ? { key: 'strip.fact.testing', vars: { done: t.done, total: t.total } } : { key: 'strip.fact.testingBare' });
    // a test none of whose questions ran, or a version the test world cannot build: not tested, never "0 of N" or "being tested"
    // a test that graded nothing says why (testWords.ts); an older host's not_run without a reason reads as before, "could not run"
    else if (t.state === 'not_run') out.push(t.of !== null ? ungradedWords(t.ungraded ?? 'could_not_run', t.of, 'fact') : { key: 'strip.fact.notTestable' });
    else if (t.passed !== null && t.of !== null && ungradedOf({ passed: t.passed, of: t.of, failed: t.failed, ungraded: t.ungraded }) !== null)
      out.push(ungradedWords(ungradedOf({ passed: t.passed, of: t.of, failed: t.failed, ungraded: t.ungraded })!, t.of, 'fact'));
    else if (t.passed !== null && t.of !== null) {
      // cases a limit stopped before their verdict are not graded: counted apart, never as tests that did not pass
      // (gradedCounts.ts's rule, inline: this file has no imports)
      const notGraded = t.failed === null || t.failed === undefined ? 0 : Math.max(0, t.of - t.passed - t.failed);
      out.push(notGraded > 0 ? { key: 'strip.fact.testsGraded', vars: { passed: t.passed, graded: t.passed + t.failed!, n: notGraded } }
        : { key: 'strip.fact.tests', vars: { passed: t.passed, of: t.of } });
    }
    // a stop the person would not guess (the checker's model provider declined): said beside the count, as the Quality tab says it
    const stop = t.state === 'passed' || t.state === 'issues' || t.state === 'not_run' ? stopWords(t.stop) : null;
    if (stop && !f.built.improving) out.push(stop);
  }
  if (live) {
    const n = f.live?.status === 'live' ? f.live.version : f.live?.stillServing ?? null;
    out.unshift(n !== null && n !== undefined ? { key: 'strip.fact.liveN', vars: { n } } : { key: 'strip.fact.live' });
  }
  if (!f.built && !live) {
    out.push({ key: 'strip.fact.nothingBuilt' });
    if (f.read !== null && f.read > 0) out.push({ key: f.read === 1 ? 'strip.fact.readOne' : 'strip.fact.read', vars: { n: f.read } });
  }
  return out.slice(0, 3);
}

/** Every card that waits for the person now, in the strip's order: the "Needs you" dock shows them all, the strip the first. */
export function openCards(f: StripFacts): Target[] {
  const out: Target[] = [];
  if (f.approval) out.push('build');
  if (f.question) out.push('question');
  if (f.key) out.push('key');
  if (f.pages) out.push('pages');
  if (f.sendFailed || f.trouble) out.push('trouble');
  const live = f.live?.status === 'live';
  if (f.built && !f.built.clicked && (f.built.canGoLive || f.built.approvable)) out.push(live && f.live && !f.live.current ? 'version' : 'golive');
  else if (f.built?.clicked && f.live && (f.live.status === 'failed' || (f.live.status === 'stopped' && f.live.canStart))) out.push('golive');
  else if (live && f.teamRestart) out.push('golive');
  return out;
}

export function nextStep(f: StripFacts): NextStep {
  const state = stateOf(f);
  const exists = existsOf(f);
  const at = (row: number, tone: Tone, happening: Words | null, action: StripAction | null): NextStep => ({ row, tone, state, happening, exists, action });
  const jump = (target: Target, key: string, vars?: Record<string, string | number>): StripAction => ({ kind: 'jump', target, label: { key, vars } });
  // 1. Nothing else can happen until the person can act at all.
  if (!f.signedIn) return at(1, 'you', { key: 'strip.signedOut' }, { kind: 'link', to: 'signin', label: { key: 'strip.do.signIn' } });
  if (f.outOfCredits) return at(1, 'you', { key: f.liveAgents ? 'strip.noCreditsLive' : 'strip.noCredits' },
    { kind: 'link', to: 'billing', label: { key: 'strip.do.addCredits' } });
  // 2 and 3: the designer's run waits for the person's click (it cannot be working at the same time).
  if (f.approval === 'build') return at(2, 'you', { key: 'strip.approval' }, jump('build', 'strip.do.reviewBuild'));
  if (f.approval) return at(2, 'you', { key: 'strip.asks' }, jump('build', 'strip.do.reviewAsk'));
  if (f.question) return at(3, 'you', { key: 'strip.question' }, jump('question', 'strip.do.answer'));
  // 6. The designer is working (a build or a test inside its turn included): the step and a clock, and a message sent meanwhile says it
  // waits. It is shown before a key or a page list that waits (proof round 1, bug 3): those stay in the dock and come back after the work.
  if (f.working) return at(6, 'working', f.queued > 0 ? { key: 'strip.workingQueued', vars: { n: f.queued } }
    : f.working.step ? { key: 'strip.workingOn', vars: { step: f.working.step } } : { key: 'strip.working' }, null);
  // 4 and 5: a card waits for the person's click.
  if (f.key) return at(4, 'you', { key: 'strip.key', vars: { name: f.key } }, jump('key', 'strip.do.addKey'));
  if (f.pages) return at(5, 'you', { key: 'strip.pages', vars: { ticked: f.pages.ticked, total: f.pages.total } }, jump('pages', 'strip.do.pages'));
  const built = f.built;
  const live = f.live?.status === 'live';
  const newer = Boolean(built && live && f.live && !f.live.current && !built.clicked && (built.canGoLive || built.approvable));
  const label = built && !built.approved ? 'strip.do.approveGoLive' : 'strip.do.goLive';
  // 7. Built and still being tested: the test is a report, Go live is open.
  if (built && !built.clicked && !newer && built.test.state === 'running' && (built.canGoLive || built.approvable))
    return at(7, 'you', { key: f.slotFull ? 'strip.slotFull' : 'strip.testingGoLive' }, jump('golive', f.slotFull ? 'dock.slotFull' : label));
  // 8. The last step did not finish, or the person's message did not arrive.
  if (f.sendFailed) return at(8, 'trouble', { key: 'strip.sendFailed' }, jump('trouble', 'strip.do.tryAgain'));
  if (f.trouble) return at(8, 'trouble', { key: f.trouble === 'limit' && f.limit && LIMIT_SENTENCES.has(f.limit) ? `strip.trouble.limit.${f.limit}` : `strip.trouble.${f.trouble}` },
    jump('trouble', f.trouble === 'unknown' ? 'strip.do.decide' : f.trouble === 'interrupted' ? 'strip.do.resume' : 'strip.do.tryAgain'));
  // 9. Built, not live: one click on the card puts it live.
  if (built && !built.clicked && !newer && (built.canGoLive || built.approvable))
    return at(9, 'you', { key: f.slotFull ? 'strip.slotFull' : 'strip.builtGoLive' }, jump('golive', f.slotFull ? 'dock.slotFull' : label));
  // 10. Go live was asked: the server is starting it, or could not.
  if (built?.clicked && f.liveOff) return at(10, 'quiet', { key: 'strip.requestedOff' }, null);
  if (built?.clicked && f.live && GOING.has(f.live.status)) return at(10, 'working', { key: 'strip.goingLive' }, null);
  if (built?.clicked && f.live && f.live.status === 'failed') return at(10, 'trouble', { key: 'strip.couldNotStart' }, jump('golive', 'strip.do.startAgain'));
  if (built?.clicked && f.live && f.live.status === 'stopped' && f.live.canStart)
    return at(10, 'you', { key: 'strip.stopped' }, jump('golive', f.slotFull ? 'dock.slotFull' : 'strip.do.startAgain'));
  // 11. A newer built version than the live one.
  if (newer) return at(11, 'you', built!.version !== null ? { key: 'strip.newerN', vars: { n: built!.version } } : { key: 'strip.newer' }, jump('version', 'strip.do.whatChanged'));
  // 12 and 13: the live agent's people. An agent stopped at its day limit answers nobody until 00:00 UTC: said first, with words for
  // the designer to raise the limit (the person adds the amount and sends them, or writes their own).
  if (live && f.dayLimit) return at(12, 'trouble', { key: 'strip.dayLimit', vars: { amount: f.dayLimit.amount, at: f.dayLimit.at } },
    { kind: 'fill', text: { key: 'strip.fill.dayLimit' }, label: { key: 'strip.do.raiseLimit' } });
  if (live && f.waiting > 0) return at(12, 'you', { key: 'strip.waiting', vars: { n: f.waiting } }, { kind: 'link', to: 'inbox', label: { key: 'strip.do.open' } });
  if (live && f.unhappy !== null && f.unhappy > 0) return at(13, 'you', { key: 'strip.unhappy', vars: { n: f.unhappy } }, { kind: 'link', to: 'unhappy', label: { key: 'strip.do.seeThem' } });
  // 15. Live and quiet. the one action is where to talk to it (or, for a public agent whose link is off, where to turn it on).
  const talk: StripAction | null = f.talk === 'team' ? { kind: 'link', to: 'team-chat', label: { key: 'strip.do.talk' } }
    : f.talk === 'public' ? { kind: 'link', to: 'public-chat', label: { key: 'strip.do.talk' } }
    : f.talk === 'public-off' ? { kind: 'link', to: 'public-link', label: { key: 'strip.do.publicLink' } } : null;
  // Proof round 2, bug 4: a team agent that needs one restart for its team chat says so here (the restart is the card's click).
  if (live && f.teamRestart) return at(15, 'you', { key: 'strip.teamRestart' }, jump('golive', 'strip.do.restart'));
  if (live) return at(15, 'live', f.conversations !== null ? { key: 'strip.liveQuiet', vars: { n: f.conversations } } : { key: 'strip.liveQuietBare' }, talk);
  // 14. The designer finished its turn and nothing waits: say so, say what exists, and leave the next word to the person. Proof round 2,
  // bug 7a: no suggested words here; the designer may have asked for files, and the strip cannot read what it asked.
  // A draft nobody has sent a message to has had no turn, so none finished: the strip shows only the state and what exists.
  if (!built) return at(14, 'quiet', f.noTurn ? null : { key: 'strip.finished' }, null);
  return at(14, 'quiet', { key: 'strip.finishedBuilt' }, null);
}

/** What the strip shows while its read of a new turn is on the way (react-query's `placeholderData`): the facts it last read for this
 * same agent, never nothing. The read's key changes with the run on screen, so each message the person sends (a removal confirmed on
 * the Knowledge tab, a file, a choice) started a read with no data, and for that moment the strip said "Draft · nothing is built yet"
 * of a built agent (final end-to-end test, 2026-12-11). Another agent's facts are never kept. */
export function keptForAgent<T>(workspaceId: string) {
  return (previous: T | undefined, query?: { queryKey: ReadonlyArray<unknown> }): T | undefined =>
    previous !== undefined && query?.queryKey[2] === workspaceId ? previous : undefined;
}

/** The agent page header's one go-live control, from the strip's own facts: `ready` (built, not live: "Go live"), `newer` (a newer built
 * version than the live one: "Go live with version N"), `live` (nothing newer waits: a quiet state), the click's way to live (`going`,
 * `requested` on a server that does not start agents, `failed`, `stopped`), `blocked` (built, neither click open yet) and `none` (nothing
 * is built). It only names the state; the click itself is the Go live card's own action. */
export type HeaderGoLive =
  | { kind: 'none' } | { kind: 'ready'; version: number | null } | { kind: 'newer'; version: number | null; live: number | null }
  | { kind: 'live'; version: number | null } | { kind: 'going' } | { kind: 'requested' } | { kind: 'failed' } | { kind: 'stopped' }
  | { kind: 'blocked'; version: number | null };

export function goLiveHeader(f: StripFacts): HeaderGoLive {
  const built = f.built;
  const live = f.live?.status === 'live';
  if (built && !built.clicked && (built.canGoLive || built.approvable)) {
    return live && f.live && !f.live.current ? { kind: 'newer', version: built.version, live: f.live.version } : { kind: 'ready', version: built.version };
  }
  if (built?.clicked && f.liveOff) return { kind: 'requested' };
  if (built?.clicked && f.live && GOING.has(f.live.status)) return { kind: 'going' };
  if (built?.clicked && f.live?.status === 'failed') return { kind: 'failed' };
  if (built?.clicked && f.live?.status === 'stopped') return { kind: 'stopped' };
  if (serving(f)) return { kind: 'live', version: live ? f.live!.version : f.live!.stillServing };
  return built ? { kind: 'blocked', version: built.version } : { kind: 'none' };
}

/** The strip beside the header's Go live: the same words, without a second way to the go-live click (Go live, Start again, See what
 * changed). Every other action stays, the team chat's one restart included (the header does not do it). */
export function besideHeader(step: NextStep): NextStep {
  const action = step.action;
  const golive = action?.kind === 'jump' && (action.target === 'version' || (action.target === 'golive' && action.label.key !== 'strip.do.restart'));
  return golive ? { ...step, action: null } : step;
}
