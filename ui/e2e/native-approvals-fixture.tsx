import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { listPendingApprovals } from '../src/api/approvalClient';
import type { PendingApprovalView } from '../src/api/generated';
import { KernelApprovalCard } from '../src/components/KernelApprovalCard';
import '../src/index.css';

// `?approval=<id>` shows another approval id (the seal plays once for each id).
const approvalId = new URLSearchParams(location.search).get('approval') ?? 'approval-private-id';

function Fixture() {
  const [rows, setRows] = useState<ReadonlyArray<PendingApprovalView>>([]);
  const [refreshes, setRefreshes] = useState(0);
  const [note, setNote] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    void listPendingApprovals({ runId: 'run-private-id', approvalIds: [approvalId], signal: controller.signal })
      .then(setRows);
    return () => controller.abort();
  }, []);
  return <main className="p-4"><h1>Requested actions</h1>
    <p>Refreshes: {refreshes}</p>
    {rows.map(approval => <KernelApprovalCard key={approval.approval_id} approval={approval}
      onRefresh={() => setRefreshes(count => count + 1)} onRequestChanges={setNote} />)}
    <label>Message your agent<textarea value={note} onChange={event => setNote(event.target.value)} /></label>
  </main>;
}
// The view mode reads the operator's access through the query client, so the card needs one around it.
const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
createRoot(document.getElementById('root')!).render(<QueryClientProvider client={client}><Fixture /></QueryClientProvider>);
