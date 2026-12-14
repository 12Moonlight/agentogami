import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import { BookOpen, Cable, Flag, FlaskConical, MessageCircle, PanelRightClose, SlidersHorizontal } from 'lucide-react';
import { readStarters } from '../api/qualityClient';
import { useApiAuthRevision } from '../hooks/useApiAuthRevision';
import { AdvancedScope, useText } from '../i18n';
import { RunConsole } from '../screens/RunConsole';
import { KnowledgeCard } from './KnowledgeCard';
import { SelfTestNotice } from './SelfTestNotice';
import { GoLiveCard } from './cards/GoLiveCard';
import { DraftCard, NeedsSide, SourcesCard } from './cards/SmallCards';
import { TestReportCard } from './cards/TestReportCard';
import { WeeklyCard } from './cards/WeeklyCard';
import { useNumber } from './hostPhrases';
import { OpsDocs } from './ops/OpsDocs';
import { Button, IconTile } from './ui/primitives';
import { useCurrentBuild } from './versionName';
import './OrigamiSheet.css';

export type SheetTab = 'try' | 'tests' | 'connect' | 'knowledge';

export function OrigamiSheet({
  hidden = false,
  workspaceId,
  sessionId,
  tab,
  onTabChange,
  onFold,
  built,
  testCounts = null,
  tryCard,
  focusTryTick,
  onOpenTryClick,
  keyCards,
  handOffReady,
  onHandOff,
  canHandOff,
  latestRunId,
  selfTestIdle,
  onContinueSelfTest,
  onAskFix,
  onStageFiles,
}: {
  hidden?: boolean;
  workspaceId: string;
  sessionId: string;
  tab: SheetTab;
  onTabChange: (tab: SheetTab) => void;
  onFold: () => void;
  built: boolean;
  testCounts?: { passed: number | null; of: number | null } | null;
  tryCard: boolean;
  focusTryTick: number;
  onOpenTryClick: () => void;
  keyCards: ReadonlySet<string>;
  handOffReady: boolean;
  onHandOff: (input: string, platformText?: string) => Promise<string>;
  canHandOff: () => boolean;
  latestRunId: string;
  selfTestIdle: boolean;
  onContinueSelfTest: () => Promise<boolean>;
  onAskFix: (note: string) => void;
  onStageFiles?: (files: File[]) => void;
}) {
  const t = useText();
  const num = useNumber();
  const revision = useApiAuthRevision();
  const [search] = useSearchParams();
  const build = useCurrentBuild(workspaceId);
  const trySurface = useRef<HTMLElement>(null);
  const [tryMounted, setTryMounted] = useState(tab === 'try');
  const [dropping, setDropping] = useState(false);
  useEffect(() => { if (tab === 'try') setTryMounted(true); }, [tab]);
  const starters = useQuery({
    queryKey: ['quality-starters', revision, workspaceId],
    retry: false,
    enabled: (tab === 'try' || tryMounted) && built,
    queryFn: ({ signal }) => readStarters(workspaceId, signal),
  });

  useEffect(() => {
    if (!focusTryTick || tab !== 'try') return;
    let frames = 0, frame = 0;
    const focusInput = () => {
      const box = trySurface.current?.querySelector<HTMLTextAreaElement>('textarea');
      if (!box && ++frames < 60) { frame = requestAnimationFrame(focusInput); return; }
      box?.focus({ preventScroll: true });
    };
    frame = requestAnimationFrame(focusInput);
    return () => cancelAnimationFrame(frame);
  }, [focusTryTick, tab]);

  const tryPage = `/workspaces/${encodeURIComponent(workspaceId)}/agent/try${search.get('try_run') ? `?try_run=${encodeURIComponent(search.get('try_run')!)}` : ''}`;
  const showTestCount = testCounts !== null && testCounts.passed !== null && testCounts.of !== null && testCounts.of > 0;

  return <aside
    id="origami-sheet"
    hidden={hidden}
    data-dropping={dropping ? 'true' : undefined}
    className="origami-sheet origami-crease-surface"
    aria-label={t('sheet.region')}
    onDragOver={event => {
      if (!onStageFiles || !event.dataTransfer.types.includes('Files')) return;
      event.preventDefault();
      if (!dropping) setDropping(true);
    }}
    onDragLeave={event => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropping(false);
    }}
    onDrop={event => {
      if (!onStageFiles || !event.dataTransfer.files.length) return;
      event.preventDefault();
      setDropping(false);
      onStageFiles(Array.from(event.dataTransfer.files));
    }}
  >
    <header className="origami-sheet-bar">
      <div role="tablist" aria-label={t('sheet.tabs')} className="origami-sheet-tabs">
        {tryCard && <button type="button" role="tab" aria-selected={tab === 'try'} className="origami-sheet-tab" onClick={() => onTabChange('try')}>
          <MessageCircle aria-hidden="true" />{t('sheet.tab.try')}
          {built && <span className="live-dot" aria-hidden="true" />}
        </button>}
        <button type="button" role="tab" aria-selected={tab === 'tests'} className="origami-sheet-tab" onClick={() => onTabChange('tests')}>
          <FlaskConical aria-hidden="true" />{t('sheet.tab.tests')}
          {showTestCount && <span className="origami-tab-count">{num(testCounts.passed!)}/{num(testCounts.of!)}</span>}
        </button>
        <button type="button" role="tab" aria-selected={tab === 'connect'} className="origami-sheet-tab" onClick={() => onTabChange('connect')}>
          <Cable aria-hidden="true" />{t('sheet.tab.connect')}
        </button>
        <button type="button" role="tab" aria-selected={tab === 'knowledge'} className="origami-sheet-tab" onClick={() => onTabChange('knowledge')}>
          <BookOpen aria-hidden="true" />{t('sheet.tab.knowledge')}
        </button>
      </div>
      <Button variant="quiet" onClick={onFold}><PanelRightClose aria-hidden="true" />{t('sheet.fold')}</Button>
    </header>

    {(tab === 'try' || tryMounted) && (built && tryCard
      ? <section ref={trySurface} hidden={tab !== 'try'} className="origami-try-surface" aria-label="Try it">
        <div className="origami-try-bar">
          <span>{build.number !== null ? t('card.try.metaN', { n: num(build.number) }) : t('card.try.meta')}</span>
          <div className="origami-try-actions">
            <Button variant="quiet" onClick={() => onAskFix(t('sheet.flagTeachPrompt'))}><Flag aria-hidden="true" />{t('sheet.flagTeach')}</Button>
            <Link className="ui-button ui-button--quiet" to={tryPage}>{t('card.try.page')}</Link>
          </div>
        </div>
        <div className="origami-try-console"><RunConsole embedded starters={starters.data?.questions} /></div>
      </section>
      : tab === 'try' ? <div className="origami-sheet-scroll"><div className="origami-paper"><p className="ui-secondary">{t('sheet.tryNotBuilt')}</p></div></div> : null)}

    {tab === 'tests' && <div className="origami-sheet-scroll">
      <GoLiveCard workspaceId={workspaceId} onAskTest={onAskFix} />
      {tryCard && built && <section data-card="try" className="talk-card" aria-label="Try it">
        <header><IconTile icon={MessageCircle} /><div><h3>{t('card.try.title')}</h3>
          <p className="talk-card-meta">{build.number !== null ? t('card.try.metaN', { n: num(build.number) }) : t('card.try.meta')}</p></div></header>
        <div className="talk-card-actions">
          <Button onClick={onOpenTryClick}>{t('card.try.open')}</Button>
          <Link className="ui-button ui-button--quiet" to={tryPage}>{t('card.try.page')}</Link>
        </div>
      </section>}
      <DraftCard workspaceId={workspaceId} ready={handOffReady} onAsk={async request => { await onHandOff(request); }} />
      <TestReportCard workspaceId={workspaceId} onAskFix={onAskFix} />
      <SelfTestNotice workspaceId={workspaceId} latestRunId={latestRunId} idle={selfTestIdle} onContinue={onContinueSelfTest} />
      <WeeklyCard workspaceId={workspaceId} />
      <SourcesCard workspaceId={workspaceId} keyCards={keyCards} />
      <div className="origami-paper">
        <NeedsSide workspaceId={workspaceId} />
      </div>
    </div>}

    {tab === 'connect' && <div className="origami-sheet-scroll">
      <GoLiveCard workspaceId={workspaceId} />
      {/* the chat page, the website widget, the API and MCP are the agent page's Use your agent tab; this tab keeps the Go live card and points there */}
      <div className="origami-paper">
        <p>{t('sheet.connect.moved')}</p>
        <Link className="ui-button ui-button--secondary" to={`/workspaces/${encodeURIComponent(workspaceId)}/agent/use`}>
          <Cable aria-hidden="true" />{t('sheet.connect.open')}
        </Link>
      </div>
    </div>}

    {tab === 'knowledge' && <div className="origami-sheet-scroll">
      <KnowledgeCard workspaceId={workspaceId} sessionId={sessionId} handOff={onHandOff} canHandOff={canHandOff} onStageToBrain={onStageFiles} showReads={false} />
      <SourcesCard workspaceId={workspaceId} keyCards={keyCards} />
      <div className="origami-paper"><AdvancedScope className="agent-advanced-tab"><OpsDocs wsId={workspaceId} /></AdvancedScope></div>
      <div className="origami-sheet-foot">
        <Link className="ui-button ui-button--secondary" to={`/workspaces/${encodeURIComponent(workspaceId)}/agent/advanced/build`}>
          <SlidersHorizontal aria-hidden="true" />{t('sheet.openAdvanced')}
        </Link>
      </div>
    </div>}
  </aside>;
}
