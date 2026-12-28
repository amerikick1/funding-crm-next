'use client';
import { useState } from 'react';
import { pager, usePager } from '@/components/crm/Pager';
import { useCrm, type Task } from '@/lib/crm/store';
import { Loading, PageHead, TaskRow } from '@/components/crm/ui';

const FILTERS: [string, string][] = [['open', 'All open'], ['overdue', 'Overdue'], ['today', 'Today'], ['upcoming', 'Upcoming'], ['done', 'Done'], ['closed', 'Closed deals']];

export function TasksPage() {
  const crm = useCrm();
  const [taskF, setTaskF] = useState('open');
  const pg = usePager();
  if (!crm) return <Loading />;
  const { S, h, c } = crm;
  const today = h.startDay(Date.now());
  const closedStages = new Set(S.stages.filter((s: any) => s.type === 'won' || s.type === 'lost').map((s: any) => s.id));
  const groups: Record<string, (t: Task) => boolean> = {
    overdue: t => !t.done && h.parseDay(t.due) < today,
    today: t => !t.done && h.parseDay(t.due) >= today && h.parseDay(t.due) < today + c.DAY,
    upcoming: t => !t.done && h.parseDay(t.due) >= today + c.DAY,
    open: t => !t.done,
    done: t => t.done,
    closed: t => { const d = t.deal && h.deal(t.deal); return !!d && closedStages.has(d.stage); },
  };
  const rows = S.tasks.filter(groups[taskF]).sort((a: Task, b: Task) => a.due.localeCompare(b.due));

  const [cleaning, setCleaning] = useState(false);
  const cleanupClosed = async () => {
    if (!confirm('Delete all tasks linked to Funded, Declined and Withdrawn deals from the database? This cannot be undone.')) return;
    setCleaning(true);
    try {
      const res = await fetch('/api/tasks/cleanup', { method: 'POST' });
      const j = await res.json();
      if (!res.ok) { alert(j.error || 'Cleanup failed'); return; }
      alert(j.message);
      window.location.reload();
    } catch { alert('Network error'); } finally { setCleaning(false); }
  };

  const bulkDelete = () => {
    const label = FILTERS.find(([k]) => k === taskF)?.[1] || taskF;
    if (!confirm(`Delete ${rows.length} tasks in "${label}"? This cannot be undone.`)) return;
    const ids = new Set(rows.map((t: Task) => t.id));
    S.tasks = S.tasks.filter((t: Task) => !ids.has(t.id));
    crm.render();
  };

  return (
    <main className="view">
      <PageHead crumb="Work" title="Tasks" sub="Follow-ups for you and the team." actions={<>
        <button className="btn" style={{ color: 'var(--bad)' }} onClick={cleanupClosed} disabled={cleaning}>{cleaning ? 'Cleaning…' : 'Clean up closed deals'}</button>
        {rows.length > 0 && <button className="btn" style={{ color: 'var(--bad)' }} onClick={bulkDelete}>Delete all ({rows.length})</button>}
        <button className="btn pri" data-act="new-task">+ New task</button>
      </>} />
      <div className="filters">
        {FILTERS.map(([k, l]) => (
          <button key={k} className={'chip' + (taskF === k ? ' on' : '')} onClick={() => setTaskF(k)}>{l} · {S.tasks.filter(groups[k]).length}</button>
        ))}
      </div>
      {(() => { const pp = pager(pg, rows); return <><div className="card list">{rows.length ? pp.items.map((t: Task) => <TaskRow key={t.id} crm={crm} t={t} />) : <p className="empty">Nothing here.</p>}</div>{pp.bar}</>; })()}
    </main>
  );
}
