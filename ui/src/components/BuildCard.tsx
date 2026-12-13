import { useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, ApiFixError, requestJson } from '../api/client';
import { notifyBlueprintChanged } from '../api/blueprintClient';
import { refreshBuildApproval } from '../api/buildCardClient';
import { useLanguage, useScopeAttributes, useText, type MessageKey } from '../i18n';
import { friendlyModel } from './modelName';
import type { AudienceValue, BuildCardView, BuildCheck, BuildChoice, BuildTool, NeedCoverage, ProfileValue } from './buildCardFields';
import { BuildChoiceGroup, type ChoiceKind } from './BuildChoiceGroup';
import { BuildChanges } from './BuildChanges';
import { withParts } from './ui/withParts';
import { shownConnections } from './connectionNames';
import { Button } from './ui/primitives';
import type { NamedQueryRow } from './approvalPresentation';
import './BuildCard.css';
import '../chat/bidi.css';

/** The part of GET /api/account/day-limit the card reads: the most this account may spend today, in micro-units. */
type DayLimitRead = { day_allowance?: { amount: number; currency: string } | null };

/**  / the one build card. In plain words it shows what the agent is for, who it serves, what it does alone
 * and what waits for a person, which sources and connections it uses (by name), and the self-test spending limit. The
 * client changes who it serves or what it does alone here; each change goes through the existing build-choice routes
 * (`PUT .../composition/audience` and `.../profile`, the human's choice and nobody else's), and the card is then read
 * again, because the approval is bound to the choice. Approving is the approval card's own decision call, not this file's.
 *
 * RF-21: the card also says whether the designer may fix its instructions and retest by itself (the autopilot window, off by default: offered, never automatic)
 * and lets the client turn it off or on before approving (`PUT .../composition/autopilot`, then the card is read again).
 *
 * Display only. Nothing here is typed by the client except the choice, and nothing is shown that the host did not send. */
export type BuildCardState = 'idle' | 'saving' | 'saved';

type Kind = ChoiceKind | 'autopilot';


export function BuildCard({ card, model, queries, onState, onChanged }: {
  card: BuildCardView; model?: string; queries: NamedQueryRow[];
  /** Reports whether a choice is being saved or saved and waiting for the card to be read again. */
  onState: (state: BuildCardState) => void;
  /** Reads the approval again (the choice changes the approval's digest, so the card is a new one). */
  onChanged: () => void;
}) {
  const t = useText();
  const { language } = useLanguage();
  const scope = useScopeAttributes();
  const [saved, setSaved] = useState<{ audience?: BuildChoice<AudienceValue>; profile?: BuildChoice<ProfileValue>;
    autopilot?: NonNullable<BuildCardView['autopilot']> }>({});
  const [saving, setSaving] = useState<Kind | null>(null);
  // The option the client pressed, shown while the host answers; the host's answer is what stays.
  const [pressed, setPressed] = useState<{ kind: Kind; value: string } | null>(null);
  const [error, setError] = useState('');
  const inFlight = useRef(false);

  async function choose(kind: Kind, value: string, revision: number) {
    if (inFlight.current || card.workspaceId === null) return;
    inFlight.current = true; setSaving(kind); setPressed({ kind, value }); setError(''); onState('saving');
    let savedChoice = false;
    try {
      if (kind === 'autopilot') {
        // RF-21: the window is part of what the approval binds, so turning it off (or on) prepares the card again, like a choice
        const record = await api.setWorkspaceBuildAutopilot(card.workspaceId, { autopilot: value as 'on' | 'off', expected_revision: revision });
        setSaved(old => ({ ...old, autopilot: { ...card.autopilot!, on: record.autopilot === 'on', revision: record.revision } }));
      } else if (kind === 'audience') {
        const record = await api.setWorkspaceBuildAudience(card.workspaceId, { audience: value as AudienceValue, expected_revision: revision });
        setSaved(old => ({ ...old, audience: { ...(card.audience!), value: record.audience, revision: record.revision, isDefault: false,
          neededByDesign: false, needsClientChoice: false } }));
      } else {
        const record = await api.setWorkspaceBuildProfile(card.workspaceId, { profile: value as 'assist' | 'act', expected_revision: revision });
        setSaved(old => ({ ...old, profile: { ...(card.profile!), value: record.profile, revision: record.revision, isDefault: false,
          neededByDesign: false } }));
      }
      savedChoice = true;
      notifyBlueprintChanged();
      // The approval is bound to the old choice: the host prepares the same approval again at the next revision (the old
      // revision is then refused), and the approvals are read again so this card is replaced by the current one.
      await refreshBuildApproval(card.workspaceId);
      onState('saved'); onChanged();
    } catch (reason) {
      // A saved choice with a card that could not be prepared again stays held: approving the old card would be refused.
      if (savedChoice) { onState('saved'); onChanged(); }
      else onState('idle');
      const status = reason instanceof ApiFixError ? reason.status : 0;
      setError(t(savedChoice ? (status === 404 ? 'buildcard.refresh.none' : status === 409 ? 'buildcard.refresh.conflict' : 'buildcard.refresh.failed')
        : (status === 409 ? 'buildcard.stale' : `buildcard.failed.${kind}`) as MessageKey));
    } finally { inFlight.current = false; setSaving(null); setPressed(null); }
  }

  const audience = card.audience && { ...card.audience, ...saved.audience };
  const profile = card.profile && { ...card.profile, ...saved.profile };
  const autopilot = card.autopilot && { ...card.autopilot, ...saved.autopilot };
  const group = (kind: ChoiceKind, current: BuildChoice<string> | null | undefined) => current && <BuildChoiceGroup kind={kind} current={current}
    offered={card.workspaceId !== null && current.revision !== null && current.allowed.length > 1} busy={saving !== null}
    pressed={pressed?.kind === kind ? pressed.value : null} onChoose={value => { void choose(kind, value, current.revision!); }} />;
  // R7b: under the knowledge names, one small line: how many documents it reads and which reading tools it gets (no line for an agent approved before)
  const tools = card.knowledgeTools && t(`buildcard.knowledge.${card.knowledgeTools.tier}.${card.knowledgeTools.documents === 1 ? 'one' : 'other'}`,
    { documents: card.knowledgeTools.documents });
  const sorted = (list: string[]) => [...list].sort((a, b) => a.localeCompare(b, language, { sensitivity: 'base', numeric: true }));
  const items = (list: string[]) => <ul>{sorted(list).map(name => <li key={name} translate="no" dir="auto" className="bidi-auto">{name}</li>)}</ul>;
  // with pinned documents, the knowledge reads as two short lists: always in front of the agent, and searched when needed
  const pinned = card.pinnedKnowledge && card.pinnedKnowledge.length ? card.pinnedKnowledge : null;
  const search = card.knowledgeSearch;
  const searched = pinned && card.knowledgeSources ? card.knowledgeSources.filter(name => !pinned.includes(name)) : null;
  const names = (key: 'knowledge' | 'connections', given: string[] | null) => { const list = given && key === 'connections' ? shownConnections(given, t('buildcard.madeTool')) : given;
    return list && <section className="build-part" aria-label={t(`buildcard.${key}`)}>
    <h4>{t(`buildcard.${key}`)}</h4>
    {key === 'knowledge' && pinned ? <>
      <p className="build-help">{t('buildcard.knowledge.pinned')}</p>{items(pinned)}
      {searched && searched.length > 0 && <><p className="build-help">{t('buildcard.knowledge.searched')}</p>{items(searched)}</>}
    </> : list.length ? items(list) : <p>{t('buildcard.none')}</p>}
    {key === 'knowledge' && tools && <p className="build-help">{tools}</p>}
    {/* which was chosen (carried whole or searched) and why; in the manifest this approval binds */}
    {key === 'knowledge' && search && (search.reason === 'chosen'
      ? <p className="build-help">{t('buildcard.knowledge.chosenSearch')}{' '}
          <span translate="no" dir="auto" className="bidi-auto">{search.why}</span></p>
      : <p className="build-help">{t(search.reason === 'default' ? 'buildcard.knowledge.byDefault' : 'buildcard.knowledge.tooLong')}</p>)}
  </section>; };
  // The host's own words for the cap ("USD 1.00") when it sends them; else the amount in the language's own money format.
  const cap = card.selfTestCap;
  const capMoney = cap && (cap.display ?? (cap.amount === null ? null
    : new Intl.NumberFormat(scope.lang ?? 'en', { style: 'currency', currency: cap.currency }).format(Number(cap.amount))));
  // Production 2026-12-11: a self-test cap above what this account may spend today can never be reached today; the card shows the
  // smaller of the two, both read from the server (the card's cap; GET /api/account/day-limit `day_allowance`, micro-units)
  const day = useQuery({ queryKey: ['day-limit'], retry: false, staleTime: 0, enabled: cap !== null,
    queryFn: ({ signal }) => requestJson<DayLimitRead>('/api/account/day-limit', { signal, cache: 'no-store' }) }).data?.day_allowance;
  const dayLower = !!(day && cap && cap.amount !== null && day.currency === cap.currency
    && day.amount < Math.round(Number(cap.amount) * 1_000_000));
  const dayMoney = dayLower && day ? `${day.currency} ${(day.amount / 1_000_000).toFixed(2)}` : null;
  const money = dayMoney ?? capMoney;

  // RF-06: how the draft covers each recorded need, as the host derived it. Only a live-data or action need with a tool the draft really
  // has reads "covered"; a behavior or knowledge need reads in neutral words (the designer's sorting alone never makes a green line).
  // A need that is not built is a plain line the client reads before approving; approving stays their choice.
  const needs = card.needsCoverage;
  const checked = needs !== null && needs.some(item => item.state !== 'not_classified');
  const needLine = (item: NonNullable<typeof needs>[number]) => {
    const names = (list: string[]) => list.join(', ');
    switch (item.state) {
      case 'covered': return t('buildcard.needs.covered', { by: names(item.coveredBy) });
      case 'by_instructions': return t('buildcard.needs.byInstructions');
      case 'from_documents': return t('buildcard.needs.fromDocuments', { docs: names(item.coveredBy) });
      case 'not_built': return t('buildcard.needs.notBuilt');
      case 'not_linked': return t('buildcard.needs.notLinked', { tools: names(item.available) });
      default: return t('buildcard.needs.notClassified');
    }
  };
  const needClass = (state: NeedCoverage['state']) => state === 'not_built' || state === 'not_linked' ? 'build-need-gap'
    : state === 'not_classified' ? 'build-need-muted' : undefined;
  // what the platform's own try record says of each query, connector operation and custom tool (never what the brain says)
  const REASONS: Record<string, MessageKey> = { shared_database: 'buildcard.checks.reason.sharedDatabase',
    changes_data: 'buildcard.checks.reason.changesData', sends_email: 'buildcard.checks.reason.sendsEmail',
    checked_against_schema: 'buildcard.checks.reason.checkedAgainstSchema' };
  const checkLine = (item: BuildCheck) => {
    if (item.state === 'untried') return t('buildcard.checks.untried');
    if (item.state === 'cannot_run_here') return t('buildcard.checks.cannotRun', { reason: t(REASONS[item.reason ?? ''] ?? 'buildcard.checks.reason.other') });
    if (item.rows !== null) return t('buildcard.checks.tried', { fact: t('buildcard.checks.rows', { rows: item.rows }) });
    if (item.status !== null) return t('buildcard.checks.tried', { fact: t('buildcard.checks.status', { status: item.status }) });
    return t('buildcard.checks.tried', { fact: t('buildcard.checks.tests') });
  };
  // what the client approves of a custom tool: what it computes, its typed inputs and output, and its exact code's hash
  const toolDetails = (tool: BuildTool) => <div className="build-tool">
    {tool.purpose !== null && <span className="bidi-auto" translate="no" dir="auto">{tool.purpose}</span>}
    {tool.inputs.length > 0 && <span>{t('buildcard.tool.inputs')}{': '}<code dir="ltr" translate="no">
      {tool.inputs.map(input => `${input.name}: ${input.type}${input.required ? '' : '?'}`).join(', ')}</code></span>}
    {tool.returns !== null && <span>{t('buildcard.tool.returns')}{': '}<code dir="ltr" translate="no">{tool.returns}</code></span>}
    {tool.pure && <span>{t('buildcard.tool.pure')}</span>}
    {tool.codeHash !== null && <span>{t('buildcard.tool.code')}{': '}<code dir="ltr" translate="no" title={tool.codeHash}>
      {tool.codeHash.slice(7, 19)}</code></span>}
    <span className="build-help">{t('buildcard.tool.help')}</span>
  </div>;
  const checks = card.checks;
  const anything = card.checks !== null || card.purpose !== null || card.assumed !== null || card.changes !== null || (needs !== null && needs.length > 0) || audience || profile || card.knowledgeSources !== null || card.connections !== null
    || card.selfTestCap !== null || card.selfTestRigour !== null || card.visitorDocuments !== null || card.autopilot !== null || card.perRunBudget !== null || card.perDayBudget !== null || model !== undefined || queries.length > 0;
  if (!anything) return <p>{t('buildcard.unavailable')}</p>;
  return <div className="build-card" {...scope}>
    {card.purpose !== null && <section className="build-part" aria-label={t('buildcard.purpose')}>
      <h4>{t('buildcard.purpose')}</h4>
      <p className="build-purpose bidi-auto" translate="no" dir="auto">{card.purpose}</p></section>}
    {/* what this rebuild changes, each part whole behind its own control; nothing for a first build */}
    {card.changes && <BuildChanges changes={card.changes} />}
    {/* the conditions the designer assumed; in the manifest this approval binds, so a changed list is a new card */}
    {card.assumed && <section className="build-part" aria-label={t('buildcard.assumed')}>
      <h4>{t('buildcard.assumed')}</h4>
      <ul>{card.assumed.map((line, index) => <li key={`${index}:${line}`} translate="no" dir="auto" className="bidi-auto">{line}</li>)}</ul>
      <p className="build-help">{t('buildcard.assumed.help')}</p></section>}
    {group('audience', audience)}
    {audience?.needsClientChoice && <p role="status" className="build-help build-must">{t('buildcard.teamOnly')}</p>}
    {group('profile', profile)}
    {(card.knowledgeSources !== null || card.connections !== null) && <div className="build-pair">
      {names('knowledge', card.knowledgeSources)}
      {names('connections', card.connections)}
    </div>}
    {/* the client's own tags, which the agent picks from on each answer; written in Settings, never by the designer */}
    {card.conversationTags && <section className="build-part" aria-label={t('buildcard.tags')}>
      <h4>{t('buildcard.tags')}</h4>
      <ul>{card.conversationTags.map(tag => <li key={tag.label} dir="auto" className="bidi-auto">{tag.label}{tag.meaning ? ` — ${tag.meaning}` : ''}</li>)}</ul>
      <p className="build-help">{t('buildcard.tags.help')}</p></section>}
    {needs && !checked && <section className="build-part" aria-label={t('buildcard.needs')}>
      <h4>{t('buildcard.needs')}</h4><p className="build-help">{t('buildcard.needs.noneChecked')}</p></section>}
    {needs && checked && <section className="build-part" aria-label={t('buildcard.needs')}>
      <h4>{t('buildcard.needs')}</h4>
      <ul className="build-needs">{needs.map(item => <li key={item.id} className={needClass(item.state)}>
        <span translate="no" dir="auto" className="bidi-auto">{item.need}</span>{': '}
        <strong>{needLine(item)}</strong></li>)}</ul>
      <p className="build-help">{t('buildcard.needs.help')}</p></section>}
    {checks && <section className="build-part" aria-label={t('buildcard.checks')}>
      <h4>{t('buildcard.checks')}</h4>
      <ul className="build-needs">{checks.map(item => <li key={`${item.kind}:${item.name}:${item.operation ?? ''}`}
        className={item.state === 'untried' ? 'build-need-gap' : item.state === 'cannot_run_here' ? 'build-need-muted' : undefined}>
        <span translate="no" dir="auto" className="bidi-auto">{item.operation ? `${item.name} · ${item.operation}` : item.name}</span>{': '}
        {checkLine(item)}{item.tool && toolDetails(item.tool)}</li>)}</ul>
      {card.checkWarnings && card.checkWarnings.map(warning => <p key={warning.connector} role="status" className="build-help build-must">
        <span translate="no" dir="auto" className="bidi-auto">{`${warning.connector} · ${warning.reads.join(', ')}`}</span>{': '}
        {t('buildcard.checks.visitorCannotCall')}</p>)}
      <p className="build-help">{t('buildcard.checks.help')}</p></section>}
    {(money || card.perRunBudget || card.perDayBudget || model !== undefined) && <div className="build-tech-grid">
      {/* the cost first (what such a self-test usually costs, when known); the most it can cost only in the details, so the ceiling
          is never read as the price beside a cost of cents */}
      {money && <section className="build-part" aria-label={t('buildcard.selfTest')}>
        <h4>{t('buildcard.selfTest')}</h4>
        {card.selfTestUsual?.display ? <p><strong dir="auto" className="bidi-auto">{t('buildcard.selfTest.about', { usual: card.selfTestUsual.display })}</strong></p>
          : <p className="build-help">{t('buildcard.selfTest.help')}</p>}
        <details className="build-cap" aria-label={t('buildcard.cap')}>
          <summary>{t('buildcard.cap')}</summary>
          <p><strong dir="ltr" translate="no">{money}</strong></p>
          {dayMoney && <p className="build-help" data-limit="day">{t('buildcard.cap.today', { amount: dayMoney })}</p>}
          <p className="build-help">{t('buildcard.cap.help')}</p></details></section>}
      {card.perRunBudget && <section className="build-part" aria-label={t('buildcard.perRun')}>
        <h4>{t('buildcard.perRun')}</h4>
        <p><strong dir="ltr" translate="no">{card.perRunBudget.display}</strong></p><p className="build-help">{t('buildcard.perRun.help')}</p></section>}
      {/* a setting with a default (the server's own day limit) that the person can change by asking the designer */}
      {card.perDayBudget && <section className="build-part" aria-label={t('buildcard.perDay')}>
        <h4>{t('buildcard.perDay')}</h4>
        <p><strong dir="ltr" translate="no">{card.perDayBudget.display}</strong></p><p className="build-help">{t('buildcard.perDay.help')}</p></section>}
      {model !== undefined && <section className="build-part" aria-label={t('buildcard.model')}>
        <h4>{t('buildcard.model')}</h4><p className="break-words" dir="ltr" translate="no">{friendlyModel(model)}</p></section>}
    </div>}
    {autopilot && <section className="build-part build-tech-box" aria-label={t('buildcard.autopilot')}>
      <h4>{t('buildcard.autopilot')}</h4>
      <p>{autopilot.on && autopilot.rounds !== null ? t('buildcard.autopilot.on', { rounds: autopilot.rounds }) : t('buildcard.autopilot.off')}</p>
      <p className="build-help">{t('buildcard.autopilot.help')}</p>
      {autopilot.origin && <p>{autopilot.origin.measured && autopilot.origin.passed !== null && autopilot.origin.of !== null
        ? t('buildcard.autopilot.origin.measured', { rounds: autopilot.origin.rounds, passed: autopilot.origin.passed, of: autopilot.origin.of })
        : t('buildcard.autopilot.origin.unmeasured', { rounds: autopilot.origin.rounds })}</p>}
      {card.workspaceId !== null && <Button variant="secondary" disabled={saving !== null}
        onClick={() => { void choose('autopilot', autopilot.on ? 'off' : 'on', autopilot.revision); }}>
        {t(autopilot.on ? 'buildcard.autopilot.turnOff' : 'buildcard.autopilot.turnOn')}</Button>}
    </section>}
    {card.selfTestRigour && <section className="build-part" aria-label={t('buildcard.rigour')}>
      <h4>{t('buildcard.rigour')}</h4>
      <p>{t('buildcard.rigour.thorough')}</p>
      {card.selfTestRigour.fromWords && <p className="build-help bidi-auto" translate="no" dir="auto">{t('buildcard.rigour.words', { words: card.selfTestRigour.fromWords })}</p>}</section>}
    {card.visitorDocuments && <section className="build-part" aria-label={t('buildcard.visitorDocs')} data-part="visitor-documents">
      <h4>{t('buildcard.visitorDocs')}</h4>
      <p>{t('buildcard.visitorDocs.on')}</p>
      {card.visitorDocuments.fromWords && <p className="build-help bidi-auto" translate="no" dir="auto">{t('buildcard.visitorDocs.words', { words: card.visitorDocuments.fromWords })}</p>}</section>}
    {queries.length > 0 && <section className="build-part" aria-label={t('buildcard.queries.title')}>
      <h4>{t('buildcard.queries.title')}</h4>
      {queries.map(query => <div key={query.name + (query.tables ? ':free' : query.sql)}>
        <p>{withParts(t('buildcard.queries.item', { rows: query.rowCap,
          tenant: query.tenantColumn ? t('buildcard.queries.tenant', { column: query.tenantColumn }) : query.open ? t('buildcard.queries.open') : '' }), {
          name: <strong translate="no" dir="ltr">{query.name}</strong>, connection: <span translate="no" dir="ltr">{query.connection}</span> })}</p>
        {query.visitor && <p>{withParts(t('buildcard.queries.visitor'), {
          parameter: <strong translate="no" dir="ltr">{query.visitor}</strong> })}</p>}
        {query.tables ? <>
          <p>{t('buildcard.queries.free')}</p>
          <ul className="build-needs">{query.tables.map(entry => <li key={entry.table} translate="no" dir="ltr">
            <strong>{entry.table}</strong>{': ' + entry.columns.join(', ')}</li>)}</ul>
          {/* shown exactly when the access carries the self-test marker, which is in its content hash: this approval covers it */}
          {query.selfTest && <p>{t('buildcard.queries.freeSelfTest')}</p>}</>
          : <pre className="break-words approval-sql" translate="no" dir="ltr">{query.sql}</pre>}
      </div>)}
      <p>{t('buildcard.queries.note')}</p>
    </section>}
    {saving !== null && <p role="status">{t('buildcard.saving')}</p>}
    {saving === null && !error && (saved.audience || saved.profile || saved.autopilot) && <p role="status">{t('buildcard.saved')}</p>}
    {error && <p role="alert">{error}</p>}
    <p className="build-help">{t('buildcard.notice')}</p>
  </div>;
}
