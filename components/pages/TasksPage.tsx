'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { pager, usePager } from '@/components/crm/Pager';
import { useCrm, type Task } from '@/lib/crm/store';
import { firstRowsShown, readTasks, useQuickCtx, useQuickPage } from '@/lib/crm/quick';
import { Av, Loading, PageHead } from '@/components/crm/ui';

const FILTERS: [string, string][] = [['mine', 'My tasks'], ['open', 'All open'], ['overdue', 'Overdue'], ['today', 'Today'], ['upcoming', 'Upcoming'], ['done', 'Done'], ['closed', 'Closed deals']];
const TASK_STATUSES = ['Pending', 'Started', 'Completed', 'Approved'] as const;
const TASK_ST_COLOR: Record<string, string> = { Pending: '#e67e22', Started: '#3498db', Completed: '#27ae60', Approved: '#8e44ad' };
function tStatus(t: Task) { if (t.status && (TASK_STATUSES as readonly string[]).includes(t.status)) return t.status; return t.done ? 'Completed' : 'Pending'; }

// The page first shows one page of tasks straight from the database (lib/crm/quick.ts). Selecting and everything that saves waits for
// the old system; then the same list goes on with its data: same filter, page and place on the page.
export function TasksPage() {
  const old = useCrm(), wait = !old;
  const [taskF, setTaskF] = useState('mine');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [cleaning, setCleaning] = useState(false);
  const pg = usePager(20);
  const fast = useQuickPage(useQuickCtx(), old || !pg.st.size ? null : { filter: taskF, skip: pg.st.p * pg.st.size, take: pg.st.size }, readTasks);   // "All" per page waits for the old system
  const isFast = wait && !!pg.st.size && !fast.failed && !!fast.crm, [wasFast, setWasFast] = useState(false);
  useEffect(() => { if (isFast || fast.failed) firstRowsShown(); }, [isFast, fast.failed]);
  const crm = old ?? fast.crm;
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
  const count = (k: string): number => (old ? S.tasks.filter(groups[k]).length : fast.n![k]);
  const rows: Task[] = old ? S.tasks.filter(groups[taskF]).sort((a: Task, b: Task) => a.due.localeCompare(b.due)) : isFast ? S.tasks : [];
  // the switch to the old system's data keeps the page, also when the number of tasks changed meanwhile
  if (wasFast !== isFast) { setWasFast(isFast); if (old && pg.st.p && pg.st.n !== rows.length) pg.set({ ...pg.st, n: rows.length }); }
  const lastPage = Math.max(0, Math.ceil(count(taskF) / (pg.st.size || 1)) - 1);
  if (isFast && fast.fresh && pg.st.p > lastPage) pg.set({ ...pg.st, p: lastPage });   // the page asked for is gone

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
        {wait ? <span className="mute" role="status">Getting ready…</span> : null}
        <button className="btn" style={{ color: 'var(--bad)' }} onClick={cleanupClosed} disabled={wait || cleaning}>{cleaning ? 'Cleaning…' : 'Clean up closed deals'}</button>
        {selected.size > 0 && <button className="btn" style={{ color: 'var(--bad)' }} onClick={deleteSelected}>Delete selected ({selected.size})</button>}
        <button className="btn pri" data-act="new-task" disabled={wait}>+ New task</button>
      </>} />
      <div className="filters">
        {FILTERS.map(([k, l]) => (
          <button key={k} className={'chip' + (taskF === k ? ' on' : '')} onClick={() => { setTaskF(k); setSelected(new Set()); if (wait && pg.st.p) pg.set({ ...pg.st, p: 0 }); }}>{l} · {count(k)}</button>
        ))}
      </div>
      {(() => {
        const pp = pager(pg, rows, isFast ? count(taskF) : undefined), busy = isFast && !fast.fresh;
        return <>
          <div className="card list" aria-busy={busy || undefined} style={busy ? { opacity: 0.5 } : undefined}>
            {rows.length ? <>
              <div style={{ padding: '8px 12px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 8 }}>
                <button className={'check' + (allChecked ? ' on' : '')} onClick={selectAll} disabled={wait} aria-label="Select all">{allChecked ? '✓' : ''}</button>
                <span className="t2">{selected.size ? `${selected.size} selected` : 'Select all'}</span>
              </div>
              {pp.items.map((t: Task) => {
                const due = h.parseDay(t.due), d = t.deal && h.deal(t.deal), late = !t.done && due < today;
                const checked = selected.has(t.id);
                const st = tStatus(t), stc = TASK_ST_COLOR[st];
                return (
                  <div key={t.id}>
                    <button className={'check' + (checked ? ' on' : '')} onClick={() => toggle(t.id)} disabled={wait} aria-label="Select">{checked ? '✓' : ''}</button>
                    <div style={{ flex: 1 }}>
                      <div className="t1" style={st === 'Completed' || st === 'Approved' ? { textDecoration: 'line-through', color: 'var(--mute)' } : undefined}>{t.title}</div>
                      <div className="t2">
                        {d ? <><Link href={`/deals/${encodeURIComponent(d.id)}`}>{d.business}</Link> · </> : null}
                        <span style={late ? { color: 'var(--bad)', fontWeight: 600 } : undefined}>{due < today + c.DAY && due >= today ? 'Today' : h.fdate(due)}</span>
                      </div>
                    </div>
                    <select value={st} disabled={wait} onChange={e => { t.status = e.target.value; t.done = e.target.value === 'Completed' || e.target.value === 'Approved'; if (t.done && d) (h as any).log?.(d, 'Task', e.target.value + ': ' + t.title); crm.render(); }} style={{ border: `1px solid ${stc}`, color: stc, background: 'transparent', borderRadius: 4, padding: '2px 6px', fontSize: 12, cursor: 'pointer' }}>
                      {TASK_STATUSES.map(s => <option key={s} value={s}>{s}</option>)}
                    </select>
                    <Av crm={crm} id={t.owner} />
                    <button className="btn sm ghost" data-act="edit-task" disabled={wait} data-id={t.id} aria-label="Edit task">✎</button>
                    <button className="btn sm ghost" onClick={() => deleteOne(t.id)} disabled={wait} aria-label="Delete task">✕</button>
                  </div>
                );
              })}
            </> : <p className="empty">{wait && !isFast ? 'Loading…' : 'Nothing here.'}</p>}
          </div>
          {pp.bar}
        </>;
      })()}
    </main>
  );
}
