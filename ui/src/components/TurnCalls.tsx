import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { readTurnCalls, type ConversationSource } from '../api/conversationsClient';
import type { ConversationSourceState } from '../api/generated';
import { useApiAuthRevision } from '../hooks/useApiAuthRevision';
import { hasMessage, useText } from '../i18n';
import { useViewMode } from '../store/viewMode';
import { AnswerTrace } from './AnswerTrace';
import { traceFromCalls } from './traceRows';
import { Button, Loader } from './ui/primitives';

/** "How it answered" for one answer of a conversation: its tool calls, read only when the person opens it. The host owns every field:
 * the outcome, the fixed code, the request as the connector sent it (no secret in it) and an excerpt of what came back. AnswerTrace
 * sets every text as a React child in a code block, so markup or an instruction in another system's answer is shown as characters and
 * never acted on. Shape: the conversation detail (ConversationsTab), one trace per answer, under its sources. */
export function TurnCalls({ workspaceId, source, sessionId, runId, sourceCount }:
  { workspaceId: string; source: ConversationSource; sessionId: string; runId: string; sourceCount?: number }) {
  const t = useText();
  const { advanced } = useViewMode();
  const revision = useApiAuthRevision();
  const [asked, setAsked] = useState(false);
  const found = useQuery({ queryKey: ['conversations', 'calls', revision, workspaceId, source, sessionId, runId], retry: false, enabled: asked,
    queryFn: ({ signal }) => readTurnCalls(workspaceId, source, sessionId, runId, signal) });
  const calls = found.data?.calls;
  const unavailable = (state: ConversationSourceState) => {
    const key = `conversations.${source}.${state.reason}`;
    return state.reason && hasMessage(key) ? t(key) : state.message || t('conversations.unavailable');
  };
  const note = found.isError ? <div role="status"><p className="conversations-note">{t('conversations.calls.error')}</p>
    <Button onClick={() => void found.refetch()}>{t('conversations.retry')}</Button></div>
    : !found.data ? <Loader label={t('conversations.calls.loading')} />
      : !calls ? <p role="status" className="conversations-note">{unavailable(found.data.state)}</p>
        : calls.calls.length === 0 ? <p className="conversations-note">{t('conversations.calls.empty')}</p>
          : calls.truncated ? <p className="conversations-note">{t('conversations.calls.truncated', { n: calls.calls.length })}</p> : null;
  return <div className="turn-calls">
    <AnswerTrace steps={calls ? traceFromCalls(calls.calls) : undefined} sources={sourceCount} advanced={advanced}
      onToggle={open => { if (open) setAsked(true); }}>{note}</AnswerTrace>
  </div>;
}
