/**  / what the single build card shows, read from the build approval's description (the strict JSON the host
 * made with `BuildSpecDestination.describe` and the client's approval binds). This is display only: the original approval
 * stays the sole input to `decideApproval`.
 *
 * THE ONE PLACE the card's fields are located. Each field lists the paths to try, first match wins; a path is a list of
 * object keys from the root of the description. The host's contract (root, 2026-10-18) is `JSON.parse(description).card`:
 *   { purpose: string|null,
 *     audience: {value, allowed, default, revision, needed_by_design, rule, needs_client_choice}, profile: {… the same},
 *     knowledge_sources: [name], knowledge_tools: {tier, documents}|absent, connections: [name], self_test_cap: {amount, currency, display}|null, per_run_budget: {amount, currency, display}|null,
 *     per_day_budget: {amount, currency, display}|null (absent on an older card) }
 * `pinned_knowledge`: `[name]`, the documents of `knowledge_sources` the agent carries whole in its prompt; absent when none is pinned.
 * `knowledge_search`: `{reason: 'default'|'too_long'}` or `{reason: 'chosen', why}`, how the agent reads its documents when the
 * platform decided it or the designer chose search; absent for an explicit pin list or an older card.
 * `changes`: `[{field, from, to}]`, what this build changes from the build approved before, each text whole; null or
 * absent for a first build.
 * `assumed`: `[line]`, the conditions and limits the designer put in the instructions that the client did not state; absent when
 * it listed none.
 * `needs_coverage` (RF-06): `{ items: [{id, need, kind, state, covered_by?, unmatched?, available?}] }`, how the draft covers each recorded need, derived
 * by the host from the needs file and the draft (never from what the brain says); `null`/absent for an older workspace.
 * `autopilot` (RF-21): `{on, rounds, revision}`, the window the approval authorizes; absent on a card made before it.
 * `checks`: `{ items: [{kind, name, operation?, state, fact?, reason?}] }`, per query, connector operation, custom tool and
 * send_email whether the platform's own try record shows it tried (`fact`: rows, HTTP status, tests) or checked but not runnable here
 * (`reason` code); absent for a draft with none of them. a custom tool's item also has `tool: {purpose, inputs: [{name, type,
 * required}], returns, pure, code_hash}`, what the client approves of it.
 * If the host moves a field, change that one line and nothing else. A field that is not there is `null` and the card draws
 * nothing for it: no value is ever made up. */
import type { ChangeValue } from './changeDiff';

const card = 'card';
export const buildCardPaths = {
  workspaceId: [['workspace_id'], [card, 'workspace_id']],
  purpose: [[card, 'purpose']],
  assumed: [[card, 'assumed']],
  changes: [[card, 'changes']],
  audience: [[card, 'audience']],
  profile: [[card, 'profile']],
  knowledgeSources: [[card, 'knowledge_sources']],
  knowledgeTools: [[card, 'knowledge_tools']],
  pinnedKnowledge: [[card, 'pinned_knowledge']],
  knowledgeSearch: [[card, 'knowledge_search']],
  connections: [[card, 'connections']],
  selfTestCap: [[card, 'self_test_cap']],
  selfTestUsual: [[card, 'self_test_usual']],
  perRunBudget: [[card, 'per_run_budget']],
  perDayBudget: [[card, 'per_day_budget']],
  selfTestRigour: [[card, 'self_test_rigour']],
  visitorDocuments: [[card, 'visitor_documents']],
  needsCoverage: [[card, 'needs_coverage']],
  autopilot: [[card, 'autopilot']],
  checks: [[card, 'checks']],
  conversationTags: [[card, 'conversation_tags']],
} as const satisfies Record<string, ReadonlyArray<ReadonlyArray<string>>>;

export type AudienceValue = 'customer' | 'internal';
export type ProfileValue = 'assist' | 'act' | 'operator';
/** A choice the client can change. `allowed` is what may be chosen (empty: nothing to choose, the value is only shown).
 * `isDefault` is true while nobody has chosen it yet (the host's default, no actor on the record); the card says so. */
export type BuildChoice<Value extends string> = {
  value: Value; allowed: readonly Value[]; revision: number | null; isDefault: boolean;
  /** The design, not the client, set this over an untouched default (the card says "Needed by this design" instead of "default"),
   * with the host's validation `rule` that needed it. */
  neededByDesign: boolean; rule: string | null;
  /** Only for an internal audience the design forced: the card cannot be approved until the client selects it themselves. */
  needsClientChoice: boolean;
  /** S2 / the host's own plain words for a value that is derived, not chosen (an agent that runs code in its own private
   * sandbox is built as `operator`; the card shows those words and offers no choice). Absent for every other choice. */
  words?: string;
};
/** RF-06: the host's own verdict on one recorded need. `covered_by` names the tools that cover a live-data or action need, or the documents a knowledge need is answered from; `unmatched`
 * the tools the brain named that the draft does not have; `available` the tools the draft has when none was named. */
export type NeedState = 'covered' | 'by_instructions' | 'from_documents' | 'not_built' | 'not_linked' | 'not_classified';
export type NeedCoverage = { id: string; need: string; kind: 'live_data' | 'action' | 'knowledge' | 'behavior' | null; state: NeedState;
  coveredBy: string[]; unmatched: string[]; available: string[] };
/** one part of the draft and what the platform's record of its try says. */
export type CheckKind = 'named_query' | 'connector' | 'custom_tool' | 'email' | 'free_sql';
export type CheckState = 'tried' | 'cannot_run_here' | 'untried';
/** what the client approves of a custom tool on the build card: its purpose, typed inputs and output, whether it is pure
 * (computes only on its arguments), and the sha256 of its exact code. */
export type BuildTool = { purpose: string | null; inputs: { name: string; type: string; required: boolean }[];
  returns: string | null; pure: boolean; codeHash: string | null };
export type BuildCheck = { kind: CheckKind; name: string; operation: string | null; state: CheckState;
  rows: number | null; status: number | null; tests: boolean; reason: string | null; tool: BuildTool | null };
export type BuildChange = { field: string; from: ChangeValue; to: ChangeValue };
export type BuildCardView = {
  workspaceId: string | null;
  purpose: string | null;
  /** what the designer assumed (the client did not state it), one line each, in the host's order; null when it listed none. */
  assumed: string[] | null;
  /** each changed part of a rebuild with its whole before and after, in the host's order; null for a first build. */
  changes: BuildChange[] | null;
  audience: BuildChoice<AudienceValue> | null;
  profile: BuildChoice<ProfileValue> | null;
  knowledgeSources: string[] | null;
  /** R7b: the reading tools the agent's knowledge gets and how many documents it reads (a website is one); null for an agent approved before. */
  knowledgeTools: { tier: 'basic' | 'full'; documents: number } | null;
  /** the documents always in front of the agent (pinned whole in its prompt); null when none is pinned (the card reads as before). */
  pinnedKnowledge: string[] | null;
  /** carried whole by the platform's default, searched because too long, or searched by the designer's choice with its reason. */
  knowledgeSearch: { reason: 'default' | 'too_long' } | { reason: 'chosen'; why: string } | null;
  connections: string[] | null;
  /** the client's conversation tags this build compiles in (`[{id, label, meaning}]`), their names; absent when none. */
  conversationTags: { label: string; meaning: string | null }[] | null;
  /** The self-test spending limit in whole currency units, as a decimal string ("1.00"), with its currency. */
  selfTestCap: { amount: string | null; currency: string; display: string | null } | null;
  /** what a self-test of this size usually costs (an observed estimate, shown only); null when the host does not know it. */
  selfTestUsual: { amount: string | null; currency: string; display: string | null } | null;
  /** What one answer of the built agent may spend (one message and its reply), as the host shows money ("USD 0.10"). */
  perRunBudget: { display: string } | null;
  /** what the agent may spend in a day (a setting with a default: the server's own day limit); null on a card without one */
  perDayBudget: { display: string } | null;
  /** P116: only when the client asked for thorough testing (every build runs the whole test set), with their own words. Standard is
   * the default and is never drawn. */
  selfTestRigour: { value: 'thorough'; fromWords: string | null } | null;
  /** Only when the client's own words say the people chatting attach documents: the live chat takes them from Go live, with those
   * words. Never drawn otherwise. */
  visitorDocuments: { value: 'on'; fromWords: string | null } | null;
  /** RF-06: every recorded need after the purpose and how the draft covers it; null when the host sent none (an older workspace). */
  needsCoverage: NeedCoverage[] | null;
  /** RF-21: the autopilot window this approval authorizes (on with its rounds, or off) and the choice's revision; null on an older card. */
  autopilot: { on: boolean; rounds: number | null; revision: number;
    /** Review finding 10: this card follows the designer's own fixing rounds: how many, and whether the result was measured on these exact
     * instructions (then `passed` of `of`). Absent on any other card. */
    origin?: { rounds: number; measured: boolean; passed: number | null; of: number | null } } | null;
  /** what was tried before it is added; null when the host sent none (a draft without queries, connectors or tools, or an older card). */
  checks: BuildCheck[] | null;
  /** W4: on a customer agent, per connector, the reads a website visitor cannot call (display only). */
  checkWarnings: { connector: string; reads: string[] }[] | null;
};

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const MAX_TEXT = 4000;

function find(description: Record<string, unknown>, paths: ReadonlyArray<ReadonlyArray<string>>): unknown {
  for (const path of paths) {
    let at: unknown = description;
    for (const key of path) at = record(at) ? at[key] : undefined;
    if (at !== undefined && at !== null) return at;
  }
  return undefined;
}

const text = (value: unknown, max = MAX_TEXT) => typeof value === 'string' && value.trim() !== '' && value.length <= max ? value : null;

/** A list of names. An entry is a string, or an object with a `name` (the host's source records); anything else is dropped. */
function names(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > 200) return null;
  const found = value.map(item => text(item, 200) ?? (record(item) ? text(item.name, 200) : null));
  return [...new Set(found.filter((item): item is string => item !== null))];
}

/** the tags as sent, each `{label, meaning}`; an entry of another shape is dropped. */
function tagsOf(value: unknown): BuildCardView['conversationTags'] {
  if (!Array.isArray(value) || value.length > 30) return null;
  const found = value.flatMap(item => {
    const label = record(item) ? text(item.label, 60) : null;
    return label && record(item) ? [{ label, meaning: text(item.meaning, 300) }] : [];
  });
  return found.length ? found : null;
}

/** lines of text in the host's order (each at most 500 characters, the designer's own bound); null when there are none. */
function lines(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > 50) return null;
  const found = value.map(item => text(item, 500)).filter((item): item is string => item !== null);
  return found.length ? found : null;
}

function changeValue(value: unknown): ChangeValue | undefined {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return value.length <= 100_000 ? value : undefined;
  if (Array.isArray(value) && value.length <= 200 && value.every(item => typeof item === 'string')) return value as string[];
  return undefined;
}

/** the changes as sent; an entry whose field or values are not of these shapes is dropped (never made up). */
function changesOf(value: unknown): BuildChange[] | null {
  if (!Array.isArray(value) || value.length > 50) return null;
  const found = value.flatMap(item => {
    if (!record(item) || typeof item.field !== 'string' || item.field === '') return [];
    const from = changeValue(item.from), to = changeValue(item.to);
    return from === undefined || to === undefined ? [] : [{ field: item.field, from, to }];
  });
  return found.length ? found : null;
}

function knowledgeSearchOf(value: unknown): BuildCardView['knowledgeSearch'] {
  if (!record(value)) return null;
  if (value.reason === 'default' || value.reason === 'too_long') return { reason: value.reason };
  const why = value.reason === 'chosen' ? text(value.why, 500) : null;
  return why ? { reason: 'chosen', why } : null;
}

function knowledgeToolsOf(value: unknown): BuildCardView['knowledgeTools'] {
  if (!record(value) || (value.tier !== 'basic' && value.tier !== 'full')) return null;
  const documents = value.documents;
  return typeof documents === 'number' && Number.isSafeInteger(documents) && documents >= 1 && documents <= 1000 ? { tier: value.tier, documents } : null;
}

function choice<Value extends string>(field: unknown, known: readonly Value[]): BuildChoice<Value> | null {
  const isKnown = (item: unknown): item is Value => typeof item === 'string' && (known as readonly string[]).includes(item);
  if (!record(field) || !isKnown(field.value)) return null;
  const chosen = field.value;
  const revision = Number.isInteger(field.revision) ? field.revision as number : null;
  // The host's list of what may be chosen. One value or none: nothing to choose, the value is only shown.
  const allowed = Array.isArray(field.allowed) ? [...new Set(field.allowed.filter(isKnown))] : [];
  return { value: chosen, allowed: allowed.length > 1 && allowed.includes(chosen) ? allowed : [], revision, isDefault: field.default === true,
    neededByDesign: field.needed_by_design === true, rule: typeof field.rule === 'string' && field.rule.length <= 100 ? field.rule : null,
    needsClientChoice: field.needs_client_choice === true,
    ...(text(field.words, 500) === null ? {} : { words: text(field.words, 500) as string }) };
}

/** The host's own words for the cap ("USD 1.00") when it sends them, else the cap from `Cost` (integer micro-units, 1_000_000 =
 * 1.00) as a decimal with at least two places. A bare number is not read: its unit would be a guess. */
function capOf(value: unknown): BuildCardView['selfTestCap'] {
  if (!record(value) || typeof value.currency !== 'string' || !/^[A-Z]{3}$/.test(value.currency)) return null;
  const display = text(value.display, 40);
  if (typeof value.amount !== 'number' || !Number.isSafeInteger(value.amount) || value.amount < 0) return display === null ? null : { amount: null, currency: value.currency, display };
  const fraction = String(value.amount % 1_000_000).padStart(6, '0').replace(/0+$/, '').padEnd(2, '0');
  return { amount: `${Math.floor(value.amount / 1_000_000)}.${fraction}`, currency: value.currency, display };
}

function perRunOf(value: unknown): BuildCardView['perRunBudget'] {
  const display = record(value) ? text(value.display, 120) : null;
  return display === null ? null : { display };
}

function rigourOf(value: unknown): BuildCardView['selfTestRigour'] {
  return record(value) && value.value === 'thorough' ? { value: 'thorough', fromWords: text(value.from_words, 500) } : null;
}

function visitorDocumentsOf(value: unknown): BuildCardView['visitorDocuments'] {
  return record(value) && value.value === 'on' ? { value: 'on', fromWords: text(value.from_words, 500) } : null;
}

const NEED_STATES: readonly NeedState[] = ['covered', 'by_instructions', 'from_documents', 'not_built', 'not_linked', 'not_classified'];
const NEED_KINDS = ['live_data', 'action', 'knowledge', 'behavior'] as const;

/** The host's audit lines. An entry with an unknown state or no text is dropped, never guessed; a list with nothing left is null. */
function needsCoverageOf(value: unknown): NeedCoverage[] | null {
  const list = record(value) && Array.isArray(value.items) && value.items.length <= 300 ? value.items : null;
  if (list === null) return null;
  const strings = (item: unknown) => Array.isArray(item) ? item.map(entry => text(entry, 200)).filter((entry): entry is string => entry !== null).slice(0, 10) : [];
  const found = list.flatMap((item): NeedCoverage[] => {
    if (!record(item)) return [];
    const need = text(item.need, 400), id = text(item.id, 20);
    const state = NEED_STATES.find(known => known === item.state);
    if (need === null || id === null || state === undefined) return [];
    const kind = NEED_KINDS.find(known => known === item.kind) ?? null;
    return [{ id, need, kind, state, coveredBy: strings(item.covered_by), unmatched: strings(item.unmatched), available: strings(item.available) }];
  });
  return found.length ? found : null;
}

function autopilotOf(value: unknown): BuildCardView['autopilot'] {
  if (!record(value) || typeof value.on !== 'boolean' || !Number.isSafeInteger(value.revision)) return null;
  const rounds = Number.isSafeInteger(value.rounds) && (value.rounds as number) > 0 ? value.rounds as number : null;
  const whole = (field: unknown) => Number.isSafeInteger(field) && (field as number) >= 0 ? field as number : null;
  const origin = record(value.origin) && whole(value.origin.rounds) && typeof value.origin.measured === 'boolean'
    ? { rounds: whole(value.origin.rounds)!, measured: value.origin.measured, passed: whole(value.origin.passed), of: whole(value.origin.of) } : undefined;
  return { on: value.on && rounds !== null, rounds, revision: value.revision as number, ...(origin ? { origin } : {}) };
}

const CHECK_KINDS: readonly CheckKind[] = ['named_query', 'connector', 'custom_tool', 'email', 'free_sql'];
const CHECK_STATES: readonly CheckState[] = ['tried', 'cannot_run_here', 'untried'];

/** The host's check lines. An entry with an unknown kind or state, or no name, is dropped; a list with nothing left is null. */
/** W4: the host's `checks.warnings` of code `visitor_cannot_call`; anything else is dropped, an empty list is null. */
function checkWarningsOf(value: unknown): { connector: string; reads: string[] }[] | null {
  const list = record(value) && Array.isArray(value.warnings) && value.warnings.length <= 100 ? value.warnings : null;
  if (list === null) return null;
  const found = list.flatMap(item => {
    if (!record(item) || item.code !== 'visitor_cannot_call' || !Array.isArray(item.reads)) return [];
    const connector = text(item.connector, 200);
    const reads = item.reads.slice(0, 100).flatMap(read => { const name = text(read, 200); return name === null ? [] : [name]; });
    return connector === null || reads.length === 0 ? [] : [{ connector, reads }];
  });
  return found.length ? found : null;
}

const IDENTIFIER = /^[a-z][a-z0-9_]{0,63}$/;
/** the host's description of a custom tool; a field it did not send, or one that is not well formed, is left out. */
function toolOf(value: unknown): BuildTool | null {
  if (!record(value)) return null;
  const inputs = Array.isArray(value.inputs) ? value.inputs.slice(0, 50).flatMap(item => record(item)
    && typeof item.name === 'string' && IDENTIFIER.test(item.name) && typeof item.type === 'string' && IDENTIFIER.test(item.type)
    ? [{ name: item.name, type: item.type, required: item.required === true }] : []) : [];
  const returns = typeof value.returns === 'string' && IDENTIFIER.test(value.returns) ? value.returns : null;
  const codeHash = typeof value.code_hash === 'string' && /^sha256:[0-9a-f]{64}$/.test(value.code_hash) ? value.code_hash : null;
  return { purpose: text(value.purpose, 300), inputs, returns, pure: value.pure === true, codeHash };
}

function checksOf(value: unknown): BuildCheck[] | null {
  const list = record(value) && Array.isArray(value.items) && value.items.length <= 300 ? value.items : null;
  if (list === null) return null;
  const whole = (field: unknown) => Number.isSafeInteger(field) && (field as number) >= 0 ? field as number : null;
  const found = list.flatMap((item): BuildCheck[] => {
    if (!record(item)) return [];
    const kind = CHECK_KINDS.find(known => known === item.kind), state = CHECK_STATES.find(known => known === item.state);
    const name = text(item.name, 200);
    if (kind === undefined || state === undefined || name === null) return [];
    const fact = record(item.fact) ? item.fact : {};
    const reason = typeof item.reason === 'string' && /^[a-z][a-z0-9_]{0,47}$/.test(item.reason) ? item.reason : null;
    return [{ kind, name, operation: text(item.operation, 200), state, rows: whole(fact.rows), status: whole(fact.status),
      tests: fact.tests === 'passed', reason, tool: kind === 'custom_tool' ? toolOf(item.tool) : null }];
  });
  return found.length ? found : null;
}

export function readBuildCard(description: Record<string, unknown>): BuildCardView {
  const at = (key: keyof typeof buildCardPaths) => find(description, buildCardPaths[key]);
  return {
    workspaceId: text(at('workspaceId'), 200),
    purpose: text(at('purpose')),
    assumed: lines(at('assumed')),
    changes: changesOf(at('changes')),
    audience: choice<AudienceValue>(at('audience'), ['customer', 'internal']),
    profile: choice<ProfileValue>(at('profile'), ['assist', 'act', 'operator']),
    knowledgeSources: names(at('knowledgeSources')),
    knowledgeTools: knowledgeToolsOf(at('knowledgeTools')),
    pinnedKnowledge: names(at('pinnedKnowledge')),
    knowledgeSearch: knowledgeSearchOf(at('knowledgeSearch')),
    connections: names(at('connections')),
    conversationTags: tagsOf(at('conversationTags')),
    selfTestCap: capOf(at('selfTestCap')),
    selfTestUsual: capOf(at('selfTestUsual')),
    perRunBudget: perRunOf(at('perRunBudget')),
    perDayBudget: perRunOf(at('perDayBudget')),
    selfTestRigour: rigourOf(at('selfTestRigour')),
    visitorDocuments: visitorDocumentsOf(at('visitorDocuments')),
    needsCoverage: needsCoverageOf(at('needsCoverage')),
    autopilot: autopilotOf(at('autopilot')),
    checks: checksOf(at('checks')),
    checkWarnings: checkWarningsOf(at('checks')),
  };
}
