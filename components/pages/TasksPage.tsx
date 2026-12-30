'use client';
import { useState } from 'react';
import Link from 'next/link';
import { pager, usePager } from '@/components/crm/Pager';
import { useCrm, type Task } from '@/lib/crm/store';
import { Av, Loading, PageHead } from '@/components/crm/ui';

const FILTERS: [string, string][] = [['mine', 'My tasks'], ['open', 'All open'], ['overdue', 'Overdue'], ['today', 'Today'], ['upcoming', 'Upcoming'], ['done', 'Done'], ['closed', 'Closed deals']];
const TASK_STATUSES = ['Pending', 'Started', 'Completed', 'Approved'] as const;
const TASK_ST_COLOR: Record<string, string> = { Pending: '#e67e22', Started: '#3498db', Completed: '#27ae60', Approved: '#8e44ad' };
function tStatus(t: Task) { if (t.status && (TASK_STATUSES as readonly string[]).includes(t.status)) return t.status; return t.done ? 'Completed' : 'Pending'; }

export function TasksPage() {
  const crm = useCrm();
  const [taskF, setTaskF] = useState('mine');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [cleaning, setCleaning] = useState(false);
  const pg = usePager();
  if (!crm) return <Loading />;
  const { S, h, c } = crm;
  const today = h.startDay(Date.now());
  const closedStages = new Set(S.stages.filter((s: any) => s.type === 'won' || s.type === 'lost').map((s: any) => s.id));
  const groups: Record<string, (t: Task) => boolean> = {
    mine: t => !t.done && t.owner === S.settings.user,
    overdue: t => !t.done && h.parseDay(t.due) < today,
    today: t => !t.done && h.parseDay(t.due) >= today && h.parseDay(t.due) < today + c.DAY,
    upcoming: t => !t.done && h.parseDay(t.due) >= today + c.DAY,
    open: t => !t.done,
    done: t => t.done,
    closed: t => { const d = t.deal && h.deal(t.deal); return !!d && closedStages.has(d.stage); },
  };
  const rows = S.tasks.filter(groups[taskF]).sort((a: Task, b: Task) => a.due.localeCompare(b.due));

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

  const toggle = (id: string) => setSelected(prev => {
    const next = new Set(prev);
    next.has(id) ? next.delete(id) : next.add(id);
    return next;
  });

  const selectAll = () => {
    const allIds = rows.map((t: Task) => t.id);
    const allSelected = allIds.every((id: string) => selected.has(id));
    setSelected(allSelected ? new Set() : new Set(allIds));
  };

  const deleteSelected = () => {
    if (!selected.size) return;
    if (!confirm(`Delete ${selected.size} selected task${selected.size > 1 ? 's' : ''}? This cannot be undone.`)) return;
    S.tasks = S.tasks.filter((t: Task) => !selected.has(t.id));
    setSelected(new Set());
    crm.render();
  };

  const deleteOne = (id: string) => {
    S.tasks = S.tasks.filter((t: Task) => t.id !== id);
    selected.delete(id);
    setSelected(new Set(selected));
    crm.render();
  };

  const allChecked = rows.length > 0 && rows.every((t: Task) => selected.has(t.id));

  return (
    <main className="view">
      <PageHead crumb="Work" title="Tasks" sub="Follow-ups for you and the team." actions={<>
        <button className="btn" style={{ color: 'var(--bad)' }} onClick={cleanupClosed} disabled={cleaning}>{cleaning ? 'Cleaning…' : 'Clean up closed deals'}</button>
        {selected.size > 0 && <button className="btn" style={{ color: 'var(--bad)' }} onClick={deleteSelected}>Delete selected ({selected.size})</button>}
        <button className="btn pri" data-act="new-task">+ New task</button>
      </>} />
      <div className="filters">
        {FILTERS.map(([k, l]) => (
          <button key={k} className={'chip' + (taskF === k ? ' on' : '')} onClick={() => { setTaskF(k); setSelected(new Set()); }}>{l} · {S.tasks.filter(groups[k]).length}</button>
        ))}
      </div>
      {(() => {
        const pp = pager(pg, rows);
        return <>
          <div className="card list">
            {rows.length ? <>
              <div style={{ padding: '8px 12px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 8 }}>
                <button className={'check' + (allChecked ? ' on' : '')} onClick={selectAll} aria-label="Select all">{allChecked ? '✓' : ''}</button>
                <span className="t2">{selected.size ? `${selected.size} selected` : 'Select all'}</span>
              </div>
              {pp.items.map((t: Task) => {
                const due = h.parseDay(t.due), d = t.deal && h.deal(t.deal), late = !t.done && due < today;
                const checked = selected.has(t.id);
                const st = tStatus(t), stc = TASK_ST_COLOR[st];
                return (
                  <div key={t.id}>
                    <button className={'check' + (checked ? ' on' : '')} onClick={() => toggle(t.id)} aria-label="Select">{checked ? '✓' : ''}</button>
                    <div style={{ flex: 1 }}>
                      <div className="t1" style={st === 'Completed' || st === 'Approved' ? { textDecoration: 'line-through', color: 'var(--mute)' } : undefined}>{t.title}</div>
                      <div className="t2">
                        {d ? <><Link href={`/deals/${encodeURIComponent(d.id)}`}>{d.business}</Link> · </> : null}
                        <span style={late ? { color: 'var(--bad)', fontWeight: 600 } : undefined}>{due < today + c.DAY && due >= today ? 'Today' : h.fdate(due)}</span>
                      </div>
                    </div>
                    <select value={st} onChange={e => { t.status = e.target.value; t.done = e.target.value === 'Completed' || e.target.value === 'Approved'; if (t.done && d) (h as any).log?.(d, 'Task', e.target.value + ': ' + t.title); crm.render(); }} style={{ border: `1px solid ${stc}`, color: stc, background: 'transparent', borderRadius: 4, padding: '2px 6px', fontSize: 12, cursor: 'pointer' }}>
                      {TASK_STATUSES.map(s => <option key={s} value={s}>{s}</option>)}
                    </select>
                    <Av crm={crm} id={t.owner} />
                    <button className="btn sm ghost" data-act="edit-task" data-id={t.id} aria-label="Edit task">✎</button>
                    <button className="btn sm ghost" onClick={() => deleteOne(t.id)} aria-label="Delete task">✕</button>
                  </div>
                );
              })}
            </> : <p className="empty">Nothing here.</p>}
          </div>
          {pp.bar}
        </>;
      })()}
    </main>
  );
}
