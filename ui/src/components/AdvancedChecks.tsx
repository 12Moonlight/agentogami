import { useQuery } from '@tanstack/react-query';
import { api, retryTransportOnce } from '../api/client';
import { readBlueprint } from '../api/blueprintClient';
import { readGates } from '../api/advancedClient';
import { readQuality } from '../api/qualityClient';
import { CompositionReport } from './CompositionReport';
import { friendlyModelsIn } from './modelName';
import { useApiAuthRevision } from '../hooks/useApiAuthRevision';
import { AdvancedScope, useLanguage, useText, type MessageKey } from '../i18n';
import { plainMoney, useHostText } from './hostPhrases';
import { ungradedOf, ungradedWords } from './testWords';
import type { QualityTotals } from '../api/generated';
import { gradedCounts } from './gradedCounts';
import { isRawHash, shortHash, useCurrentBuild, type CurrentBuild } from './versionName';
import { Badge, Card, EmptyState, ErrorState, Loader } from './ui/primitives';
import { useAgentNext } from './StatusStrip';
import './AdvancedViews.css';

/** 05.27 Checks tab (Advanced): each readiness check with the record it rests on. It only reads what the
 * engine already stores: the gate ladder (status.json gates, set by verified events only), the blueprint's tiles
 * (each with the origin of its state), the saved design's validation report, the persisted sandbox test output of
 * each custom tool, and the latest stored test result. Nothing here sets, clears or approves a check. It reads in the person's
 * language; what the host wrote (a tile's summary and origin, a finding) is shown as written, a known sentence in Persian. */
const gateOrder = ['needs_confirmed', 'urls_approved', 'ingest_verified', 'business_confirmed', 'connection_tested', 'scopes_approved',
  'spec_valid', 'spec_confirmed', 'tools_tested', 'tool_registered', 'first_run_ok', 'eval_accepted', 'shipped'] as const;
type Gate = (typeof gateOrder)[number];

/** A per-run spend in the host's six decimals ("0.050000 USD per run") as Studio writes money ("$0.05 per run"). */
export function plainRunSpend(text: string, locale?: string): string {
  return text.replace(/ · (\d+(?:\.\d+)?) ([A-Z]{3}) per run$/, (_all, amount: string, currency: string) => ` · ${plainMoney(Number(amount), currency, locale)} per run`);
}

export function ChecksTab({ workspaceId }: { workspaceId: string }) {
  const t = useText();
  const host = useHostText();
  const { language } = useLanguage();
  const revision = useApiAuthRevision();
  const gates = useQuery({ queryKey: ['gates', revision, workspaceId], retry: false,
    // A failed gate sends no event: the page reads the record again.
    refetchInterval: 10_000, queryFn: ({ signal }) => readGates(workspaceId, signal) });
  const blueprint = useQuery({ queryKey: ['blueprint', revision, workspaceId], retry: retryTransportOnce,
    queryFn: ({ signal }) => readBlueprint(workspaceId, signal) });
  const composition = useQuery({ queryKey: ['composition', revision, workspaceId], retry: false,
    queryFn: () => api.workspaceComposition(workspaceId) });
  const tools = useQuery({ queryKey: ['tools-checks', revision, workspaceId], retry: false,
    queryFn: () => api.tools(workspaceId) });
  const quality = useQuery({ queryKey: ['quality', revision, workspaceId], retry: false,
    queryFn: ({ signal }) => readQuality(workspaceId, signal) });
  const findings = composition.data ? [...composition.data.report.refusals, ...(composition.data.report.validation?.refusals ?? [])] : [];
  const tested = (tools.data?.tools ?? []).filter(tool => tool.sandbox_report);
  const report = quality.data?.report ?? null;
  const build = useCurrentBuild(workspaceId);
  // Each line says what the rest of this page shows (final pass round 7). The ledger rows behind several lines are not written on today's
  // path from one message to a live agent, so a line also reads the record the page shows beside it, and never contradicts it:
  // - done, from that record: the stored sources and the live view (the agent's one read, `GET …/next`), the composition check, a
  //   stored test report, the Purpose tile "Verified" (the client's recorded confirmation) and the approved build;
  // - "Not needed" when it does not apply: no connection, no custom tool, and accepting the test results (a built agent goes live
  //   at the person's click; the test is a report);
  // - hidden on a built agent when it is about the person confirming something no record of today's path holds (the list of pages,
  //   the business summary, what the agent may reach, the custom tool), unless the ledger has it.
  // Only a "passed" or "Not needed" is taken from these reads; a stored "failed" stays, and nothing here sets a gate.
  const next = useAgentNext(workspaceId).data;
  const built = next?.built != null;
  const tile = (key: string) => blueprint.data?.tiles.find(item => item.key === key);
  const noConnections = composition.data !== undefined && (composition.data.connectors ?? []).length === 0;
  const noTools = tools.data !== undefined && tools.data.tools.length === 0;
  const recorded: Partial<Record<Gate, boolean>> = { ingest_verified: (next?.read ?? 0) > 0,
    shipped: next?.live?.status === 'live' || next?.live?.still_serving != null,
    first_run_ok: report !== null, needs_confirmed: tile('purpose')?.state === 'verified',
    spec_valid: composition.data?.report.ok === true, spec_confirmed: next?.built?.approved === true,
    connection_tested: !noConnections && tile('connections')?.state === 'verified',
    tools_tested: !noTools && (tools.data?.tools ?? []).every(item => item.tests_passed === true) };
  const notNeeded: Partial<Record<Gate, boolean>> = { connection_tested: noConnections, scopes_approved: noConnections,
    tools_tested: noTools, tool_registered: noTools, eval_accepted: built,
    ingest_verified: built && (next?.read ?? 0) === 0 && tile('knowledge')?.state === 'not_started' };
  const unrecorded: readonly Gate[] = ['urls_approved', 'business_confirmed', 'scopes_approved', 'tool_registered'];
  const stateOf = (key: Gate): string | undefined | null => {
    const stored = gates.data?.gates[key]?.state;
    if (stored === 'passed' || stored === 'failed') return stored;
    if (recorded[key]) return 'passed';
    if (notNeeded[key]) return 'not_needed';
    return built && unrecorded.includes(key) ? null : stored;   // null: hidden
  };
  const dirty = gates.data ? Object.entries(gates.data.dirty).filter(([, changed]) => changed).map(([name]) => name) : [];
  return <div className="adv-checks">
    <Card aria-label={t('checks.ladder')} className="adv-card"><h3>{t('checks.ladder')}</h3>
      {gates.isError ? <ErrorState title={t('checks.ladder.unavailable')} description={t('checks.ladder.unread')} />
        : !gates.data ? <Loader label={t('checks.ladder.loading')} />
        : <ol className="adv-ladder">{gateOrder.map(key => {
          const state = stateOf(key);
          if (state === null) return null;
          return <li key={key} data-gate={key} data-state={state ?? 'waiting'}><span>{t(`checks.gate.${key}` as MessageKey)}</span>
            <Badge mark tone={state === 'passed' ? 'success' : state === 'failed' ? 'danger' : 'neutral'}>
              {t(state === 'passed' ? 'checks.passed' : state === 'failed' ? 'checks.failed' : state === 'not_needed' ? 'checks.notNeeded' : 'checks.notYet')}</Badge></li>;
        })}</ol>}
      {dirty.length > 0 && <p>{t('checks.changed', { parts: dirty.join(', ') })}</p>}
    </Card>
    <Card aria-label={t('checks.records')} className="adv-card"><h3>{t('checks.records.title')}</h3>
      {blueprint.isError ? <ErrorState title={t('checks.records.unavailable')} description={t('checks.records.unread')} />
        : !blueprint.data ? <Loader label={t('checks.records.loading')} />
        : <ul className="adv-records">{blueprint.data.tiles.map(tile => <li key={tile.key} data-tile={tile.key} data-state={tile.state}>
          <strong>{t(`blueprint.tile.${tile.key}` as MessageKey)}</strong> <Badge mark tone={tile.state === 'verified' ? 'success' : tile.state === 'needs_you' ? 'warning' : 'neutral'}>
            {/* an agent with no connection, or a built one with no knowledge: the tile and the readiness line say the same "Not needed",
                never "Not started" beside it */}
            {tile.state === 'not_started' && ((tile.key === 'connections' && noConnections) || (tile.key === 'knowledge' && notNeeded.ingest_verified))
              ? t('checks.notNeeded') : t(`blueprint.state.${tile.state}` as MessageKey)}</Badge>
          <p dir="auto" className="bidi-auto">{tile.key === 'model' ? friendlyModelsIn(host.phrase(tile.summary))
            : host.phrase(tile.key === 'guardrails' ? plainRunSpend(tile.summary, language === 'en' ? undefined : language) : tile.summary)}</p>
          <p>{t('checks.origin')} <span dir="auto" className="bidi-auto">{host.phrase(tile.origin)}</span></p></li>)}</ul>}
    </Card>
    <Card aria-label={t('checks.validation')} className="adv-card"><h3>{t('checks.validation')}</h3>
      {composition.isError ? <p>{t('checks.validation.none')}</p>
        : !composition.data ? <Loader label={t('checks.validation.loading')} />
        : <><Badge mark tone={composition.data.report.ok ? 'success' : 'warning'}>{t(composition.data.report.ok ? 'checks.validation.ok' : 'checks.validation.changes')}</Badge>
          {findings.length > 0 && <ul aria-label={t('checks.validation.findings')}>{findings.map((finding, index) =>
            <li key={`${finding.rule}:${finding.where}:${index}`} dir="auto" className="bidi-auto">{finding.message}{finding.hint && ` ${finding.hint}`}</li>)}</ul>}</>}
    </Card>
    {/* the Composition step is no longer in the flow; operators still see what the saved design declares (read only, the engine's names) */}
    <AdvancedScope><CompositionReport workspaceId={workspaceId} readOnly className="adv-card" /></AdvancedScope>
    <Card aria-label={t('checks.output')} className="adv-card"><h3>{t('checks.output')}</h3>
      {tools.isError ? <p>{t('checks.output.unread')}</p> : !tools.data ? <Loader label={t('checks.output.loading')} />
        : tested.length === 0 ? <EmptyState title={t('checks.output.none')} description={t('checks.output.noneHint')} />
        : tested.map(tool => { const name = tool.name.replace(/[_.]/g, ' ');
          return <details key={tool.name} className="adv-test"><summary><bdi>{name}</bdi> · {t(tool.sandbox_report!.ok ? 'checks.output.passed' : 'checks.output.failed')}</summary>
            <pre dir="ltr" aria-label={t('checks.output.of', { name })}>{(tool.sandbox_report!.stdout ?? '') + (tool.sandbox_report!.stderr ? `\n${tool.sandbox_report!.stderr}` : '')}</pre></details>; })}
    </Card>
    <Card aria-label={t('checks.result')} className="adv-card"><h3>{t('checks.result')}</h3>
      {quality.isError ? <p>{t('checks.result.unread')}</p> : !quality.data ? <Loader label={t('checks.result.loading')} />
        : report === null ? <p>{t('checks.result.none')}</p>
        : <TestResultLine totals={report.totals} untested={report.untested?.length ?? 0} version={report.current.version} build={build} />}
    </Card>
  </div>;
}

/** The latest test result, counted as every other place counts it (`gradedCounts`): a case with no verdict is not graded and never
 * an answer to improve; the version is its number when it is the current build's, otherwise a short hash. */
function TestResultLine({ totals, untested, version, build }: { totals: QualityTotals; untested: number; version: string; build: CurrentBuild }) {
  const t = useText();
  const counts = gradedCounts(totals.passed, totals.of, totals.failed);
  const nothing = ungradedOf({ passed: totals.passed, of: totals.of, failed: totals.failed, untested, stopped: totals.incomplete });
  const fact = nothing ? (words => t(words.key as MessageKey, words.vars))(ungradedWords(nothing, totals.of, 'fact'))
    : counts.notGraded > 0 ? t('strip.fact.testsGraded', { passed: counts.passed, graded: counts.graded, n: counts.notGraded })
    : t('strip.fact.tests', { passed: totals.passed, of: totals.of });
  const named = build.hash !== null && build.hash === version && build.number !== null ? t('version.number', { n: build.number })
    : t('checks.result.version', { version: isRawHash(version) ? shortHash(version) : version });
  const verdict = counts.failed > 0 ? t('checks.result.improve') : counts.notGraded === 0 && totals.passed === totals.of ? t('checks.result.allPassed') : '';
  return <p>{fact} · <bdi>{named}</bdi>.{verdict && ` ${verdict}`}</p>;
}
