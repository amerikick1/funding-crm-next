'use client';
/* eslint-disable @typescript-eslint/no-explicit-any */
import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { WfModal } from './WfModal';
import { PERSON, wfGet, wfPost } from '@/lib/workflows/client';

const STATE: Record<string, [string, string]> = { ...PERSON, active: ['In sequence', 'b-good'], dnc: ['Do Not Call', 'b-bad'], left: ['Not in sequence', ''] };

export function EligiblePeople({ folder, title, noun = 'merchant', onClose, onChange }: { folder: string; title: string; noun?: string; onClose: () => void; onChange: () => void }) {
  const [d, setD] = useState<{ workflow: string | null; rows: any[]; total: number; page: number; pageSize: number } | null>(null);
  const [q, setQ] = useState('');
  const [group, setGroup] = useState('');
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [page, setPage] = useState(1);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ bad: boolean; text: string } | null>(null);
  const debounce = useRef<any>(null);

  const load = useCallback(async (pg = 1, search = '') => {
    const params = new URLSearchParams({ eligible: folder, page: String(pg), pageSize: '50' });
    if (search) params.set('search', search);
    const r = await wfGet('?' + params.toString());
    setD(r);
    setPage(pg);
  }, [folder]);

  useEffect(() => { load(1, q).catch((e) => setMsg({ bad: true, text: e.message })); }, [load]);

  const onSearch = (v: string) => {
    setQ(v);
    clearTimeout(debounce.current);
    debounce.current = setTimeout(() => { load(1, v).catch((e) => setMsg({ bad: true, text: e.message })); }, 400);
  };

  const goPage = (pg: number) => { load(pg, q).catch((e) => setMsg({ bad: true, text: e.message })); };

  const set = async (action: 'pause' | 'resume', ids: string[]) => {
    setBusy(true); setMsg(null);
    try {
      const r = await wfPost(action, { folder, merchants: ids });
      await load(page, q); setSel(new Set()); onChange();
      setMsg({ bad: false, text: `${r.done} ${action === 'pause' ? 'paused' : 'resumed'}.${r.blocked.length ? ` Not resumed: ${r.blocked.map((b: any) => `${b.email} (${b.why})`).join(', ')}.` : ''}` });
    } catch (e) { setMsg({ bad: true, text: (e as Error).message }); }
    setBusy(false);
  };

  const rows = d?.rows || [];
  const total = d?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / (d?.pageSize || 50)));
  const can = (r: any) => ['active', 'paused'].includes(r.state), free = rows.filter(can), ready = !!d?.workflow && !busy;
  const picked = rows.filter((r) => sel.has(r.id)), on = picked.filter((r) => r.state === 'active').map((r) => r.id), off = picked.filter((r) => r.state === 'paused').map((r) => r.id);
  const n = (s: string) => rows.filter((r) => r.state === s).length;
  const toggle = (id: string) => setSel((s) => { const x = new Set(s); if (!x.delete(id)) x.add(id); return x; });
  const allOn = free.length > 0 && free.every((r) => sel.has(r.id));

  return (
    <WfModal title={title} onClose={onClose} wide>
      {d ? <p className="mute" style={{ margin: '0 0 10px' }}>{total} {noun}{total === 1 ? '' : 's'} · {n('active')} in sequence · {n('paused')} paused{rows.length - n('active') - n('paused') > 0 ? ` · ${rows.length - n('active') - n('paused')} not getting emails` : ''}</p> : null}
      {d && !d.workflow ? <div className="alert acc"><span>Save this folder's workflow first. Then you can pause and resume people here.</span></div> : null}
      {msg ? <div className={'alert ' + (msg.bad ? 'warn' : 'good')} role={msg.bad ? 'alert' : 'status'}><span>{msg.text}</span></div> : null}
      <div className="filters">
        <input autoFocus placeholder="Search business, contact, email or lender" value={q} onChange={(e) => onSearch(e.target.value)} aria-label={`Search ${noun}s`} style={{ flex: 1, minWidth: 220 }} />
        {on.length ? <button className="btn" disabled={!ready} onClick={() => set('pause', on)}>Pause {on.length}</button> : null}
        {off.length ? <button className="btn" disabled={!ready} onClick={() => set('resume', off)}>Resume {off.length}</button> : null}
      </div>
      {!d && !msg ? <div className="mute"><span className="spinner" />Loading…</div> : null}
      {d ? <>
        <label className="row" style={{ padding: '6px 10px', fontWeight: 600, cursor: 'pointer' }}><input type="checkbox" checked={allOn} disabled={!free.length || !ready}
          onChange={() => setSel((s) => { const x = new Set(s); for (const r of free) { if (allOn) x.delete(r.id); else x.add(r.id); } return x; })} />Select all {free.length}</label>
        <div style={{ maxHeight: '48vh', overflow: 'auto', border: '1px solid var(--line)', borderRadius: 10 }}>
          {rows.map((r) => (
            <div key={r.id} style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', padding: '8px 10px', borderBottom: '1px solid var(--line)' }}>
              <label style={{ display: 'flex', gap: 10, alignItems: 'center', flex: '1 1 260px', minWidth: 0, cursor: can(r) && ready ? 'pointer' : 'default' }}>
                <input type="checkbox" disabled={!can(r) || !ready} checked={sel.has(r.id) && can(r)} onChange={() => toggle(r.id)} aria-label={`Select ${r.business || r.email}`} />
                <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}><b>{r.business || r.name || r.email}</b><span className="mute" style={{ display: 'block', fontSize: 13 }}>{[r.name, r.email, r.lender].filter(Boolean).join(' · ')}</span>
                  {r.step || (r.note && !can(r)) ? <span className="mute" style={{ display: 'block', fontSize: 13 }}>{r.step ? `On step ${r.step}` : r.note}</span> : null}</span>
              </label>
              {r.deal_code ? <Link href={'/deals/' + encodeURIComponent(r.deal_code)} style={{ fontSize: 13 }}>{r.deal_code}</Link> : null}
              <span className={'badge ' + STATE[r.state][1]}>{STATE[r.state][0]}</span>
              <span style={{ width: 82 }}>{can(r) ? <button className="btn sm" style={{ width: '100%' }} disabled={!ready} onClick={() => set(r.state === 'active' ? 'pause' : 'resume', [r.id])}>{r.state === 'active' ? 'Pause' : 'Resume'}</button> : null}</span>
            </div>
          ))}
          {!rows.length ? <div className="mute" style={{ padding: 14 }}>{total ? 'Nobody found.' : `No ${noun}s in this folder yet.`}</div> : null}
        </div>
        {totalPages > 1 ? <div className="row" style={{ gap: 8, marginTop: 10, justifyContent: 'center', alignItems: 'center' }}>
          <button className="btn sm" disabled={page <= 1} onClick={() => goPage(page - 1)}>← Previous</button>
          <span className="mute" style={{ fontSize: 13 }}>Page {page} of {totalPages} · {total} total</span>
          <button className="btn sm" disabled={page >= totalPages} onClick={() => goPage(page + 1)}>Next →</button>
        </div> : null}
      </> : null}
      <div className="mact"><button className="btn" onClick={onClose}>Close</button></div>
    </WfModal>
  );
}
