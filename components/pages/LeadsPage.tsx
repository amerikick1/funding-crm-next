'use client';
import { usePager, pager } from '@/components/crm/Pager';
import Link from 'next/link';
import { useState } from 'react';
import { useCrm } from '@/lib/crm/store';
import { Av, Loading, Options, PageHead, dealHref } from '@/components/crm/ui';
import { useSession } from '@/components/auth/SessionProvider';
import { isGlobal } from '@/lib/crm/access';

const STATUSES = ['New', 'Contacted', 'Qualified', 'Unqualified', 'Converted'];

// Leads: status filter chips, table, inline status change, edit, convert to deal.
// Saving actions (new, edit, status, convert) run through the original action handlers via data-act.
// Select and delete leads: Global Admin / Owner only (Alex, 1/2/27). The database also lets only Global Admins delete.
export function LeadsPage() {
  const crm = useCrm();
  const pg = usePager();
  const [leadF, setLeadF] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const session = useSession();
  const owner = isGlobal(session);
  if (!crm) return <Loading />;
  const { S, h } = crm;
  const counts = (s: string) => S.leads.filter((l: any) => !s || l.status === s).length;
  const rows = S.leads.filter((l: any) => !leadF || l.status === leadF).sort((a: any, b: any) => b.created - a.created);
  const toggle = (id: string) => setSelected(prev => { const next = new Set(prev); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const allChecked = rows.length > 0 && rows.every((l: any) => selected.has(l.id));
  const selectAll = () => setSelected(allChecked ? new Set() : new Set(rows.map((l: any) => l.id)));
  const remove = (ids: string[]) => {
    if (!owner || !ids.length) return;
    if (!confirm(`Delete ${ids.length} lead${ids.length > 1 ? 's' : ''}? This cannot be undone.`)) return;
    const gone = new Set(ids);
    S.leads = S.leads.filter((l: any) => !gone.has(l.id));
    window.__CRM_BOOT?.persist(S); // save now, so the delete reaches the database
    setSelected(new Set());
    crm.render();
  };

  return (
    <main className="view">
      <PageHead
        crumb="Pipeline"
        title="Leads"
        sub="Inquiries that have not become a deal yet. Qualify them, then convert them into a deal."
        actions={<>{owner && selected.size > 0 ? <button className="btn" style={{ color: 'var(--bad)' }} onClick={() => remove([...selected])}>Delete selected ({selected.size})</button> : null}<button className="btn pri" data-act="new-lead">+ New lead</button></>}
      />
      <div className="filters">
        {['', ...STATUSES].map(s => (
          <button key={s || 'all'} className={'chip' + (leadF === s ? ' on' : '')} onClick={() => setLeadF(s)}>{s || 'All'} · {counts(s)}</button>
        ))}
      </div>
      <div className="tw">
        <table className="stack">
          <thead><tr>{owner ? <th><button className={'check' + (allChecked ? ' on' : '')} onClick={selectAll} aria-label="Select all">{allChecked ? '✓' : ''}</button></th> : null}<th>Lead</th><th>Contact</th><th>Source</th><th>Product</th><th className="num">Requested</th><th>Status</th><th>Owner</th><th>Created</th><th></th></tr></thead>
          <tbody>
            {rows.length ? pager(pg, rows).items.map((l: any) => (
              <tr key={l.id}>
                {owner ? <td><button className={'check' + (selected.has(l.id) ? ' on' : '')} onClick={() => toggle(l.id)} aria-label="Select">{selected.has(l.id) ? '✓' : ''}</button></td> : null}
                <td><div className="t1">{l.business}</div><div className="t2">{l.id} · {l.city}, {l.state}</div></td>
                <td>{l.name}<div className="t2">{l.phone}</div></td>
                <td>{l.source}</td>
                <td>{l.product}</td>
                <td className="num">{h.money(l.amount)}</td>
                <td>
                  {/* Uncontrolled: the original change handler reads the new value and saves it. */}
                  <select key={l.id + l.status} className="inp" data-act="lead-status" data-id={l.id} aria-label="Status" defaultValue={l.status}>
                    <Options items={STATUSES} />
                  </select>
                </td>
                <td><Av crm={crm} id={l.owner} /></td>
                <td className="t2">{h.ago(l.created)}</td>
                <td>
                  <div className="row" style={{ flexWrap: 'nowrap' }}>
                    <button className="btn sm" data-act="edit-lead" data-id={l.id}>Edit</button>
                    {l.status === 'Converted'
                      ? l.deal ? <Link className="btn sm" href={dealHref(l.deal)}>Open deal</Link> : null
                      : <button className="btn sm pri" data-act="convert" data-id={l.id}>Convert</button>}
                    {owner ? <button className="btn sm ghost" onClick={() => remove([l.id])} aria-label="Delete lead">✕</button> : null}
                  </div>
                </td>
              </tr>
            )) : <tr><td colSpan={owner ? 10 : 9} className="empty">No leads here.</td></tr>}
          </tbody>
        </table>
        {pager(pg, rows).bar}
      </div>
    </main>
  );
}
