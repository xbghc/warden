import type { ReactNode } from 'react';

export function StatusBadge({ status, children }: { status?: string; children: ReactNode }) {
  // The statuses Task Chat shows: a conversation's status, and `uncertain` for an unfinished tool.
  const tone =
    status === 'error' ? 'error' : status === 'connected' ? 'success' : status === 'waiting_permission' || status === 'uncertain' ? 'warning' : 'neutral';
  return <span className={`status-badge status-badge-${tone}`}>{children}</span>;
}
