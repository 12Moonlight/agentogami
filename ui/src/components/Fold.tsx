import type { ReactNode } from 'react';
import './Fold.css';

/** A quiet "Details" fold: the developer words (model ids, token limits, cache and test timings) wait behind one line, so a business
 * user meets plain words first. A native `details`, so it works with the keyboard and a screen reader. Uncontrolled unless the caller
 * passes `open` and `onToggle` (a form that must show a field it found invalid). */
export function Fold({ summary, children, className = '', open, onToggle }: {
  summary: string; children: ReactNode; className?: string; open?: boolean; onToggle?: (open: boolean) => void;
}) {
  return <details className={`fold ${className}`.trim()} open={open} onToggle={onToggle ? event => onToggle(event.currentTarget.open) : undefined}>
    <summary>{summary}</summary>
    <div className="fold-body">{children}</div>
  </details>;
}
