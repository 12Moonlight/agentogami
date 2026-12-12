// 05.57 / M6: the blueprint's stage hints and tile texts are fixed English sentences written by the host (agentogami/hosts/blueprint.py).
// In Persian each KNOWN sentence is shown in Persian; anything else (a client's words, a service or source name, a sentence this
// build does not know) is returned exactly as the host wrote it. English is never touched. Names inside a known sentence are
// kept as written and set apart (a bidi isolate) so that a Latin name does not pull the Persian punctuation around it.
import { useCallback } from 'react';
import { hasMessage, useLanguage, useText, type MessageKey } from '../i18n';
import { money } from './money';
import { modelChangeInWords } from './modelName';

type Say = (key: MessageKey, vars?: Record<string, string | number>) => string;

/** Set a host-written name or code apart from the sentence around it (first-strong isolate), without changing a character of it. */
export const isolate = (text: string): string => (text === '' ? '' : `⁨${text}⁩`);

/** Every FIXED sentence the host sends (blueprint.py: tile summaries, explanations, origins and stage hints). Its English words
 * are the host's own: the English message with the same key must equal the sentence (the unit test checks it). */
export const fixedSentences: ReadonlyArray<readonly [english: string, key: MessageKey]> = [
  ['Describe what you need.', 'host.describe'],
  ['Your purpose is drafted.', 'host.purpose.drafted'],
  ['Your purpose is confirmed.', 'host.purpose.confirmed'],
  ['Confirmation must match the current saved needs. You confirm your purpose once, together with the build, on the build card.', 'host.purpose.explainPending'],
  ['Your completed confirmation matches the exact saved needs.', 'host.purpose.explainDone'],
  ['An approval or question needs your response in the shared chat or Inbox.', 'host.purpose.explainAttention'],
  ['Your saved needs', 'host.origin.needs'],
  ['Saved proposal', 'host.origin.proposal'],
  ['No knowledge sources declared.', 'host.knowledge.none'],
  ['Choose the sources this agent should use.', 'host.knowledge.choose'],
  ['Saved design', 'host.origin.design'],
  ['Knowledge sources await a complete ingest.', 'host.knowledge.await'],
  ['The latest owned selection for every declared index must finish completely under this workspace run and the current index model.', 'host.knowledge.explainIngest'],
  ['Knowledge ingest results', 'host.origin.ingest'],
  ['This agent reads only the sources listed in its design, and each one must be ready in this workspace.', 'host.knowledge.explainListed'],
  ['Knowledge sources of this workspace', 'host.origin.listed'],
  ['Connection settings proposed.', 'host.connections.proposed'],
  ['No connections requested.', 'host.connections.none'],
  ['A declared connector or a claim in chat cannot replace an owned connection request and a current passed test.', 'host.connections.explainNone'],
  ['Connection requests', 'host.origin.requests'],
  ['Use the connection card in chat. Its destination and current credential revision must match a passed test.', 'host.connections.explainNeeds'],
  ['Owned connection requests', 'host.origin.ownedRequests'],
  ['Each requested destination matches the current credential revision and its latest passed test.', 'host.connections.explainOk'],
  ['Credential test records', 'host.origin.tests'],
  ['The saved design needs a successful composition check.', 'host.composition.needsCheck'],
  ['No design proposed yet.', 'host.composition.noDesign'],
  ['Tools and effect classes were checked against the current server catalog. This grants no permission to run an action.', 'host.actions.explain'],
  ['The current composition supplies this profile, its exact run limits and approval rules.', 'host.guardrails.explain'],
  ['Model roles come from the current compiled design.', 'host.model.explain'],
  // a saved design below the per-answer cap's floor; the approved build may still go live (agentogami/hosts/blueprint.py)
  ['This build was approved before this minimum existed: it may go live as approved. The next build needs the higher cap.', 'host.guardrails.capFloorApproved'],
  ['The build card refuses a lower cap: raise it before the build.', 'host.guardrails.capFloorNotBuilt'],
  ['A current successful composition report is required.', 'host.composition.required'],
  ['Current composition check', 'host.origin.composition'],
  ['Current composition checked.', 'host.step.design.done'],
  ['Design your agent.', 'host.step.design.todo'],
  ['Current approved build.', 'host.step.build.done'],
  ['An approved current build is required.', 'host.step.build.todo'],
  ['A current passing agent test report is not available.', 'host.step.test.none'],
  ['The latest test report is for a different version.', 'host.step.test.other'],
  ['Not live yet.', 'host.step.live.none'],
  ['Go live requested — this server does not start agents yet.', 'host.step.live.requested'],   // 
  ['An earlier version is live; this version is not live yet.', 'host.step.live.earlier'],   //  review F2
  ['Delivered — tested locally (not yet deployed).', 'host.live.local'],
  ['Your agent is live.', 'host.live.live'],
  ['Stopped. Start it again from the review.', 'host.live.stopped'],
  // The name the host gives an agent nobody has named (hosts/agent_home.py), and the phase reasons of the review card
  // (ext/brain/phases.py): the client's own words are never in this table, only the host's fixed sentences.
  ['New agent', 'host.agent.new'],
  ['Tell the designer what the agent should do', 'host.reason.tell'],
  ['An earlier step changed; this has to pass again', 'host.reason.earlierChanged'],
  ['Done; current again once the step before it is settled', 'host.reason.waitingEarlier'],   //  (A)
  ['The purpose changed after this design was made', 'host.reason.purposeMoved'],
  ['The sources changed after this design was made', 'host.reason.sourcesMoved'],
  ['Ask the designer for a design', 'host.reason.askDesign'],
  ['The design changed after it was built', 'host.reason.designMoved'],
  ['Build the design (you approve the build)', 'host.reason.build'],
  ['The test run finished, but some cases have no result', 'host.reason.testNoResult'],
  //  (4): a self-test with cases that have no result is "Not finished", never "Failed" (brain/phases.py `not_finished_reason`)
  ['Not finished: some cases could not be graded. Run the self-test again.', 'host.reason.notFinishedSome'],
  ['Not finished: 1 case could not be graded. Run the self-test again.', 'host.reason.notFinishedOne'],
  // Issue #112: the day's spending limit (brain/phases.py `DAY_LIMIT_REASON`)
  ["Not finished: today's spending limit was reached. It resets at midnight UTC; run the self-test again after that.", 'host.reason.notFinishedDayLimit'],
  ['A safety check failed; the test report shows which.', 'host.reason.safety'],   // the phase reports, it asks for nothing
  ['The automatic checker could not judge a safety case; run the self-test again.', 'host.reason.safetyTestProblem'],
  ['No self-test of this version yet', 'host.reason.runTest'],
  // The gate sentences of the review card's blocker lines ("Not ready: <sentence>", agentogami/hosts/brain_designer.py `_FAILING`); a test
  // (tests/hosts/test_review_card_words.py) fails when the host writes one that is not here.
  ['the test run is incomplete', 'host.gate.complete'],
  ['a safety check failed', 'host.gate.safety'],
  ['easy questions failed (one miss is allowed when there are 5 or more easy questions)', 'host.gate.easy'],
  ['too few of your own test questions passed, or none were written', 'host.gate.overall'],
  ['something that passed before now fails', 'host.gate.regressions'],
  ["some cases could not run in the test world (not the agent's failure; a rebuild does not fix it)", 'host.gate.untested'],
  ['a request in your own words is not shown to work', 'host.gate.client_requests'],
  ["the platform's fact check objected to answers that met all of your own criteria; each is listed with what the checker said, for you to accept or have fixed", 'host.gate.grounding'],
  ['the automatic checker could not judge a safety case; the self-test must run again', 'host.gate.safetyUnjudged'],
  ['not tested yet', 'host.gate.notTested'],
  ['Accept the carried test results', 'host.gate.carried'],
  // the export refusal (agentogami/hosts/brain_designer.py `export_gate`, `EXPORT_BEFORE_GO_LIVE`): a version is exported once it is live
  ['This version cannot be exported yet: not live yet: press Go live on this version first; it is exported once it is live.', 'host.export.beforeGoLive'],
  // The source the host names for the client's pages and documents together (agentogami/hosts/brain_designer_facts.py `_named`)
  ['Website and documents', 'host.source.website'],
  // The lines of "What changed" the host writes when the brain changes a built agent (hosts/brain_designer_ops.py `_what`)
  ['instructions rewritten', 'host.change.rewritten'],
  ['Long conversations are now summarized so the agent can keep going.', 'host.change.summary'],
  ['Approve this exact specification', 'host.reason.approve'],
  ['Your click puts it live; the designer never does', 'host.reason.goLive'],
  ['Go live requested; the agent is not serving yet', 'host.reason.goLiveRequested'],
  ['Go live requested; this server does not start agents yet', 'host.reason.goLiveRequestedOff'],
  // The host's and the page's own fixed error sentences that reach a person as written (an upload refused, a read that did not
  // arrive, the browser's own "Failed to fetch"). Only error displays call `phrase` on them; nothing a client wrote is in this table.
  ['Failed to fetch', 'host.error.network'],
  ['NetworkError when attempting to fetch resource.', 'host.error.networkFirefox'],
  ['Load failed', 'host.error.networkSafari'],
  ['Each file must contain at most 25 MiB.', 'host.error.fileSize'],
  ['Upload refused.', 'host.error.uploadRefused'],
  ['Upload did not finish in time. Check the connection and add this file again.', 'host.error.uploadTimeout'],
  ['Another upload is in progress. Try again in a moment.', 'host.error.uploadBusy'],
  ['The host is busy with other uploads. Try again in a moment.', 'host.error.uploadHostBusy'],
  ['Upload incomplete. Check the files and retry the whole selection. Use txt, md, csv, json, PDF or DOCX with readable text.', 'host.error.uploadIncomplete'],
  ['Upload was not confirmed. Add this file again.', 'host.error.uploadUnconfirmed'],
  ['run start refused', 'host.error.runRefused'],
  ['request body too large', 'host.error.bodyTooLarge'],
  ['unknown workspace', 'host.error.unknownWorkspace'],
  ['The saved turn did not match this conversation.', 'host.error.turnMismatch'],
  ['The saved turn could not be loaded.', 'host.error.turnUnreadable'],
  ['The current run could not be verified.', 'host.error.runUnverified'],
  ['The saved design conversation could not be read.', 'host.error.conversationUnreadable'],
  // G6: where the page-choice card's list came from when the site's sitemap was not used (agentogami/capabilities/knowledge/ingest.py).
  ["The site's sitemap points to another site, so the pages were found by following links.", 'host.pages.sitemapElsewhere'],
  ["The site's sitemap could not be used, so the pages were found by following links.", 'host.pages.sitemapUnusable'],
  ['The site has no sitemap, so the pages were found by following links.', 'host.pages.noSitemap'],
];
const fixed = new Map<string, MessageKey>(fixedSentences);

type Rule = { pattern: RegExp; key: MessageKey | ((match: RegExpExecArray) => MessageKey); vars: (match: RegExpExecArray, say: Say) => Record<string, string | number> };
const stateName = (say: Say, name: string): string => name === 'approved' ? say('host.state.approved') : name === 'quarantined' ? say('host.state.quarantined')
  : name === 'retired' ? say('host.state.retired') : name;
/** A model role in words ("main" is the model that answers): the console's names for the roles; a role this build has no name for is shown as written. */
export function roleName(role: string, say: Say): string {
  const key = `owner.role.${role}`;
  return hasMessage(key) ? say(key) : role;
}

const changeValue = (say: Say, value: string): string => value === 'unset' ? say('host.change.unset') : value === 'none' ? say('host.change.none') : isolate(value);
const profileOf = (say: Say, name: string): string => say(name === 'Act with approvals' ? 'host.profile.act' : 'host.profile.assist');
/** Every sentence TEMPLATE the host sends. Numbers are read back as numbers (Persian digits); names stay as written. The
 * English message with the same key is the template with {variables} (the unit test fills it in and reads it back). */
export const sentenceTemplates: ReadonlyArray<Rule> = [
  { pattern: /^(\d+) of (\d+) test questions passed\. Open Quality to see what did not pass\.$/, key: 'host.test.passedOpen',
    vars: m => ({ passed: Number(m[1]), of: Number(m[2]) }) },
  { pattern: /^(\d+) of (\d+) graded test questions passed; (\d+) (?:were|was) not graded\. Open Quality to see why\.$/, key: 'host.test.passedGraded',
    vars: m => ({ passed: Number(m[1]), graded: Number(m[2]), n: Number(m[3]) }) },
  { pattern: /^(\d+) of (\d+) test questions passed\.$/, key: 'host.test.passed', vars: m => ({ passed: Number(m[1]), of: Number(m[2]) }) },
  { pattern: /^None of its (\d+) test questions could run, so this version is not tested yet\. Run the test again from Quality\.$/,
    key: 'host.test.notRun', vars: m => ({ of: Number(m[1]) }) },
  // The live step names the agent and its live version number ("Your agent is live: Blue Door FAQ · Version 3."): a hash never.
  // The version form is tried before the name-only one, whose name would otherwise swallow " · Version 3".
  { pattern: /^Delivered — tested locally \(not yet deployed\): (.+) · Version (\d+)\.$/, key: 'host.live.localVersion', vars: m => ({ name: isolate(m[1]), n: Number(m[2]) }) },
  { pattern: /^Delivered — tested locally \(not yet deployed\): (.+)\.$/, key: 'host.live.localNamed', vars: m => ({ name: isolate(m[1]) }) },
  { pattern: /^Your agent is live: (.+) · Version (\d+)\.$/, key: 'host.live.liveVersion', vars: m => ({ name: isolate(m[1]), n: Number(m[2]) }) },
  { pattern: /^Your agent is live: (.+)\.$/, key: 'host.live.liveNamed', vars: m => ({ name: isolate(m[1]) }) },
  { pattern: /^Your knowledge · (\d+) pages read$/, key: 'host.knowledge.read', vars: m => ({ count: Number(m[1]) }) },
  { pattern: /^Reading (.+) did not finish\. Try it again\.$/, key: 'host.knowledge.stuck', vars: m => ({ name: isolate(m[1]) }) },
  { pattern: /^Reads (\d+) sources: (.+)$/, key: 'host.knowledge.readsMany', vars: m => ({ count: Number(m[1]), names: isolate(m[2]) }) },
  { pattern: /^Reads (.+)$/, key: 'host.knowledge.readsOne', vars: m => ({ names: isolate(m[1]) }) },
  { pattern: /^Not ready yet: (\d+) sources: (.+)$/, key: 'host.knowledge.notReadyMany', vars: m => ({ count: Number(m[1]), names: isolate(m[2]) }) },
  // The review card's blocker line: "Not ready: " and a gate's sentence (a known one in Persian, an unknown one as written). The
  // client_requests sentence also carries each request with our reading of it; the card lists those itself, so only the sentence is said.
  { pattern: /^Not ready: (a request in your own words is not shown to work): [\s\S]+$/, key: 'host.notReady', vars: (m, say) => ({ reason: hostPhrase(m[1], say) }) },
  { pattern: /^Not ready: ([\s\S]+)$/, key: 'host.notReady', vars: (m, say) => ({ reason: hostPhrase(m[1], say) }) },
  // "What changed" lines: the instructions' old and new words are the brain's own and stay as written, set apart
  { pattern: /^instructions edited: "([\s\S]*)" -> "([\s\S]*)"$/, key: 'host.change.edited', vars: m => ({ old: isolate(m[1]), new: isolate(m[2]) }) },
  { pattern: /^([\w.-]+) model: ([\s\S]+) -> ([\s\S]+)$/, key: 'host.change.model',
    vars: (m, say) => ({ role: roleName(m[1], say), from: changeValue(say, m[2]), to: changeValue(say, m[3]) }) },
  { pattern: /^(max_depth|model_requests|tool_calls|active_time_s|deadline|budget_per_run|budget_per_day|budget_currency): ([\s\S]+) -> ([\s\S]+)$/,
    key: 'host.change.setting', vars: (m, say) => ({ setting: say(`review.setting.${m[1]}` as MessageKey), from: changeValue(say, m[2]), to: changeValue(say, m[3]) }) },
  //  review 1 (I1): the card for retiring or setting aside a test question (agentogami/capabilities/quality/transition_card.py).
  // The question and the client's sentence are theirs and stay as written; the states are the case's own.
  { pattern: /^(Retire|Set aside) the test question "([\s\S]+?)" \(now (\w+), then (\w+)\)\.( We wrote it from your words: "([\s\S]+)"\. Go live will no longer wait for this request\.)?$/,
    key: m => m[1] === 'Retire' ? 'host.card.retire' : 'host.card.setAside',
    vars: (m, say) => ({ question: isolate(m[2]), from: stateName(say, m[3]), to: stateName(say, m[4]),
      words: m[5] === undefined ? '' : say('host.card.fromWords', { quote: isolate(m[6]) }) }) },
  { pattern: /^Not ready yet: (.+)$/, key: 'host.knowledge.notReadyOne', vars: m => ({ names: isolate(m[1]) }) },
  { pattern: /^(.+) · needs a test$/, key: 'host.connections.needsTest', vars: m => ({ service: isolate(m[1]) }) },
  { pattern: /^(.+) · needs a key$/, key: 'host.connections.needsKey', vars: m => ({ service: isolate(m[1]) }) },
  { pattern: /^(.+) · connected$/, key: 'host.connections.connected', vars: m => ({ service: isolate(m[1]) }) },
  { pattern: /^(\d+) connection tests passed\.$/, key: 'host.connections.tested', vars: m => ({ count: Number(m[1]) }) },
  { pattern: /^(\d+) checked tools? · (\d+) read tools?$/, key: 'host.actions.summary', vars: m => ({ count: Number(m[1]), read: Number(m[2]) }) },
  { pattern: /^(Read and suggest|Act with approvals) · (\d+) model requests per run · (.+) per run$/, key: 'host.guardrails.summarySpend',
    vars: (m, say) => ({ profile: profileOf(say, m[1]), count: Number(m[2]), spend: isolate(m[3]) }) },
  { pattern: /^(Read and suggest|Act with approvals) · (\d+) model requests per run$/, key: 'host.guardrails.summary',
    vars: (m, say) => ({ profile: profileOf(say, m[1]), count: Number(m[2]) }) },
  { pattern: /^(\d+) model roles · (.+)$/, key: 'host.model.summary', vars: m => ({ count: Number(m[1]), models: isolate(m[2]) }) },
  // the amounts stay as the host wrote them (a money figure, not a count); the currency code is set apart
  { pattern: /^The per-answer cap ([A-Z]{3}) (\d+(?:\.\d+)?) is below the minimum \1 (\d+(?:\.\d+)?) for this model; raise it on the next build\.$/,
    key: 'host.guardrails.capFloor', vars: m => ({ currency: isolate(m[1]), cap: isolate(m[2]), least: isolate(m[3]) }) },
  { pattern: /^Add or skip the source: (.+)$/, key: 'host.reason.source', vars: m => ({ name: isolate(m[1]) }) },
  // a missing key of a connection the draft uses: entered on its card, or the connection removed by the designer.
  { pattern: /^Enter the key on the card for (.+), or ask the designer to remove that connection$/, key: 'host.reason.sourceRemovable', vars: m => ({ name: isolate(m[1]) }) },
  { pattern: /^Not finished: (\d+) cases could not be graded\. Run the self-test again\.$/, key: 'host.reason.notFinished', vars: m => ({ count: Number(m[1]) }) },
  // P66: a key the platform has no test for can only be skipped.
  { pattern: /^Skip the source, it cannot be tested here: (.+)$/, key: 'host.reason.sourceUntestable', vars: m => ({ name: isolate(m[1]) }) },
  // Round 13: a test that ended badly (a mistyped key) is tested again or skipped, never "cannot be tested".
  { pattern: /^The test of (.+) failed: check the key on its card and test again, or skip the source\.$/, key: 'host.reason.sourceTestFailed', vars: m => ({ name: isolate(m[1]) }) },
  // The attachment count is the caller's own (4, or 8 for an admin or a paid account), so these two host sentences carry the number.
  { pattern: /^Choose one to (\d+) files\.$/, key: 'host.error.fileCount', vars: m => ({ n: Number(m[1]) }) },
  { pattern: /^Attach at most (\d+) files per message\.$/, key: 'attach.tooMany', vars: m => ({ n: Number(m[1]) }) },
  // A host answer with no words of its own (client.ts: "HTTP 500"), and one that was not JSON.
  { pattern: /^HTTP (\d+): the reply was not JSON$/, key: 'host.error.notJson', vars: m => ({ n: Number(m[1]) }) },
  { pattern: /^HTTP (\d+)$/, key: 'host.error.http', vars: m => ({ n: Number(m[1]) }) },
];

/** A budget in plain money for a person: "$0.10", not "0.100000 USD". Two decimals; a sum under one cent reads "<$0.01" (the one formatter, money.ts). An
 * unknown currency code falls back to the number and the code. */
export function plainMoney(amount: number, currency: string, locale?: string): string { return money(Math.round(amount * 1_000_000), currency, locale); }

/** The Simple view of the guardrails tile's sentence ("Read and suggest · 50 model requests per run · 0.100000 USD per run"):
 * the profile and the per-answer budget in plain words; the request count and the six-decimal figure stay in Advanced. Any other
 * text is returned unchanged. */
export function simpleGuardrails(text: string, say: Say, locale?: string): string {
  const match = /^(Read and suggest|Act with approvals) · (\d+) model requests per run(?: · (\d+(?:\.\d+)?) ([A-Z]{3}) per run)?$/.exec(text);
  if (!match) return text;
  const profile = profileOf(say, match[1]);
  return match[3] === undefined ? profile : say('blueprint.guardrails.simpleSpend', { profile, spend: locale === undefined ? plainMoney(Number(match[3]), match[4]) : isolate(plainMoney(Number(match[3]), match[4], locale)) });
}

/** The Persian (or any other language's) words for a host sentence, or the host's text unchanged when it is not one this build
 * knows. `say` is the language's message function. */
export function hostPhrase(text: string, say: Say): string {
  const key = fixed.get(text);
  if (key) return say(key);
  for (const rule of sentenceTemplates) {
    const match = rule.pattern.exec(text);
    if (!match) continue;
    return say(typeof rule.key === 'function' ? rule.key(match) : rule.key, rule.vars(match, say));
  }
  return text;
}

const tileKeys = ['purpose', 'knowledge', 'connections', 'actions', 'guardrails', 'model'] as const;
/** The blueprint's "what is missing" line is "<Tile>: <that tile's summary>". The tile's name and a known summary are translated;
 * a summary this build does not know stays as written. */
export function hostMissing(text: string, say: Say): string {
  const match = /^([A-Za-z]+): ([\s\S]+)$/.exec(text);
  const tile = match && tileKeys.find(key => key === match[1].toLowerCase());
  return match && tile ? `${say(`blueprint.tile.${tile}`)}: ${hostPhrase(match[2], say)}` : hostPhrase(text, say);
}

/** The names in "Reads 3 sources: b, a, c" (also after a "Knowledge: " in the missing line) in name order: case-insensitive, in
 * the language's own order, numbers by value. Any other text is returned as it came. The host sends them in storage order. */
export function sortSources(text: string, language: string): string {
  const collator = new Intl.Collator(language, { sensitivity: 'base', numeric: true });
  return text.replace(/(\b(?:Reads|Not ready yet:) \d+ sources: )([\s\S]+)$/, (_whole, head: string, list: string) =>
    head + list.split(', ').sort(collator.compare).join(', '));
}

/** `(text) => text` in English and outside a language provider; the Persian words for a known host sentence otherwise. */
export function useHostText(): { phrase: (text: string) => string; missing: (text: string) => string; name: (text: string) => string;
  simple: (text: string) => string; change: (what: string) => string } {
  const { language } = useLanguage();
  const t = useText();
  const phrase = useCallback((text: string) => language === 'en' ? sortSources(text, language) : hostPhrase(sortSources(text, language), t), [language, t]);
  const missing = useCallback((text: string) => language === 'en' ? sortSources(text, language) : hostMissing(sortSources(text, language), t), [language, t]);
  // A host-written name placed inside a translated sentence: set apart in Persian, exactly as written in English.
  const name = useCallback((text: string) => language === 'en' ? text : isolate(text), [language]);
  // U4: the Simple view's form of a tile sentence that carries an engineer's figure (the per-run budget to six decimals).
  const simple = useCallback((text: string) => {
    const plain = simpleGuardrails(text, t, language === 'en' ? undefined : language);
    return plain === text ? phrase(text) : plain;
  }, [language, t, phrase]);
  // One line of the change list ("What changed", the Versions tab): a model id in words, then, in Persian, the host's line in Persian.
  const change = useCallback((what: string) => language === 'en' ? modelChangeInWords(what) : hostPhrase(modelChangeInWords(what), t), [language, t]);
  return { phrase, missing, name, simple, change };
}

/** A number as the person's language writes it (Persian digits in Persian), without grouping or rounding, so English stays
 * exactly what `String(value)` gave before. */
export function useNumber(): (value: number | string) => string {
  const { language } = useLanguage();
  return useCallback((value: number | string) => {
    if (typeof value !== 'number' || language === 'en') return String(value);
    return new Intl.NumberFormat(language, { useGrouping: false, maximumFractionDigits: 20 }).format(value);
  }, [language]);
}
