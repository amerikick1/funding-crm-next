'use client';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import * as C from '@/lib/crm/calc';
import { useRouter } from 'next/navigation';
import { setMine, timelineState, useCrm, useMine, type Crm, type Deal, type Lead, type Task } from '@/lib/crm/store';
import { firstRowsShown, readHome, useQuickCtx, useQuickPage } from '@/lib/crm/quick';
import { TimelineNote } from '@/components/crm/TimelineNote';
import { useSession } from '@/components/auth/SessionProvider';
import { canMoney } from '@/lib/crm/access';
import { Av, Loading, PageHead, ScopeSeg, StBadge, dealHref } from '@/components/crm/ui';

const offerValue = (d: Deal) => { const os = ((d as any).offers || []).filter((o: any) => o.status !== 'Declined' && o.status !== 'Revised'); const acc = os.find((o: any) => o.status === 'Accepted'); return acc ? acc.amount || 0 : os.length ? Math.max(...os.map((o: any) => o.amount || 0)) : d.amount || 0; }; // Pipeline value: approved deals not closed (Offers Received, Offer Accepted, Offer Not Accepted), best live offer each. Home dashboard: same sections, numbers and wording as the original home() + My view scope.
/** This month's PSF from the Funding Book, for the whole team. */
function PsfCard({ money }: { money: (n: number) => string }) {
  const [d, setD] = useState<{ total: number; monthTotal: number; withPsf: number; fundings: number } | null>(null);
  const [err, setErr] = useState('');
  useEffect(() => { fetch('/api/fundings/psf').then(async (r) => { const j = await r.json(); if (!r.ok) throw new Error(j.error); setD(j); }).catch((e) => setErr(e.message || 'Could not read the Funding Book')); }, []);
  return <div className="card kpi"><small>PSF 2026</small><b>{d ? money(d.total) : err ? '—' : '…'}</b><span>{d ? `${money(d.monthTotal)} this month · ${d.withPsf} of ${d.fundings} fundings, from the Funding Book` : err || 'Reading the Funding Book'}</span></div>;
}

/** What Home shows. The old system's data is counted here; until that is ready the database sends the same numbers (home_page, lib/crm/quick.ts). */
type Figures = { open: number; new: number; stalled: number; overdue: number; pipe: { n: number; v: number }; weighted: number | null; offers: { n: number; first: string | null; commission: number | null }; ready: string[];
  missing: { n: number; items: number }; funded: { n: number; merchants: number; amount: number; commission: number } | null; month: Record<string, { n: number; v: number }>; renewals: Deal[] };
function figures({ S, h }: Crm, mine: boolean): Figures {
  const me = S.settings.user;
  // My view: only my deals and tasks (leads stay all, as in the original).
  const deals: Deal[] = mine ? S.deals.filter((d: Deal) => d.owner === me) : S.deals;
  const tasks: Task[] = mine ? S.tasks.filter((t: Task) => t.owner === me) : S.tasks;
  const today = h.startDay(Date.now()), mStart = C.monthStart(Date.now()), od = deals.filter(h.open);
  const pipeDeals = deals.filter(d => ['OFR', 'ACC', 'ONA'].includes(d.stage));
  const fundedM: any[] = C.fundingRowsOf(deals).filter((d: any) => d.funding.date >= mStart); // one row per funding
  const offersWaiting = od.filter(d => d.stage === 'OFR');
  const missingDocs = od.filter(d => h.missing(d).length && h.sIdx(d.stage) >= h.sIdx('APP'));
  // this month's submissions: rows from the submission sheet's month tab (ref GS-…, some dated late last month) plus Gmail / Jotform deals created this month
  const month: Figures['month'] = {};
  for (const d of deals) if (String((d as any).ref || '').startsWith('GS-') || d.created >= mStart) { const m = (month[d.stage] ||= { n: 0, v: 0 }); m.n++; m.v += d.amount; }
  return {
    open: od.length, new: deals.filter(d => d.created >= today).length, // applications in from Gmail / Jotform today
    stalled: od.filter(h.stalled).length, overdue: tasks.filter(t => !t.done && h.parseDay(t.due) < today).length,
    pipe: { n: pipeDeals.length, v: pipeDeals.reduce((a, d) => a + offerValue(d), 0) }, weighted: od.reduce((a, d) => a + h.estComm(d) * h.stage(d.stage).prob, 0),
    offers: { n: offersWaiting.length, first: offersWaiting[0]?.id ?? null, commission: offersWaiting.reduce((a, d) => a + h.estComm(d), 0) },
    ready: od.filter(d => d.stage === 'RDY').map(d => d.business), missing: { n: missingDocs.length, items: missingDocs.reduce((a, d) => a + h.missing(d).length, 0) },
    funded: { n: fundedM.length, merchants: C.merchantCount(fundedM), amount: fundedM.reduce((a, d) => a + d.funding.amount, 0), commission: fundedM.reduce((a, d) => a + d.funding.commission, 0) },
    month, renewals: deals,
  };
}
const focusOnce = (el: HTMLInputElement | null) => el?.focus();   // a fixed function: React calls it when the box opens, not on every redraw

// Home first shows numbers and lists straight from the database. Buttons that save wait for the old system; then the page goes on with its data.
export function HomePage() {
  const old = useCrm(), wait = !old;
  const mine = useMine();
  const router = useRouter();
  const ses = useSession();
  const [renP, setRenP] = useState<'day' | 'week' | 'month' | 'm3' | 'all' | 'past' | 'pending'>('month');
  const [renSort, setRenSort] = useState<'oldest' | 'newest'>('oldest');
  const [editingRenewal, setEditingRenewal] = useState<string | null>(null);
  const [renewalSaving, setRenewalSaving] = useState(false);
  const [snoozingRenewal, setSnoozingRenewal] = useState<string | null>(null);
  const [selTasks, setSelTasks] = useState<Set<string>>(new Set());
  // the old system knows who is stalled only once its timeline is here, so until then that number stays the database's
  const fast = useQuickPage(useQuickCtx(), old && timelineState() !== 'loading' ? null : { mine }, readHome), isFast = wait && !fast.failed && !!fast.crm;
  useEffect(() => { if (isFast || fast.failed) firstRowsShown(); }, [isFast, fast.failed]);
  const crm = old ?? (isFast ? fast.crm : null);
  if (!crm) return <Loading />;
  const { S, h } = crm;
  const me = S.settings.user;
  const tlReady = timelineState() === 'ready', dbStalled = !fast.failed && fast.fresh && timelineState() !== 'error' && fast.n ? (fast.n.stalled as number) : null;
  const fig = old ? figures(old, mine) : (fast.n as Figures), stalled = old && !tlReady && dbStalled !== null ? dbStalled : fig.stalled, known = isFast || tlReady || dbStalled !== null;
  const tasks: Task[] = old && mine ? S.tasks.filter((t: Task) => t.owner === me) : S.tasks;
  const now = Date.now(), today = h.startDay(now);
  const hr = new Date().getHours(), greet = hr < 12 ? 'Good morning' : hr < 18 ? 'Good afternoon' : 'Good evening';
  const s = (n: number, one: string, many: string) => (n > 1 ? many : one);

  const items = [
    fig.offers.n && [dealHref(fig.offers.first!), 'a', `${fig.offers.n} deal${s(fig.offers.n, '', 's')} with offers on the table${canMoney(ses) ? `, about ${h.money(fig.offers.commission!)} in commission` : ''} waiting on a decision.`],
    fig.ready.length && ['/fit', '', `${fig.ready.length} complete file${s(fig.ready.length, '', 's')} ready for lender matching: ${fig.ready.join(', ')}.`],
    fig.missing.n && ['/documents', 'a', `${fig.missing.n} applications blocked on documents (${fig.missing.items} items outstanding).`],
    stalled && ['/deals', 'r', `${stalled} open deal${s(stalled, ' has', 's have')} had no activity for 3+ days.`],
    fig.overdue && ['/tasks', 'r', `${fig.overdue} task${s(fig.overdue, ' is', 's are')} overdue.`],
    canMoney(ses) && fig.funded!.n && ['/commissions', 'g', `${fig.funded!.n} funding${s(fig.funded!.n, '', 's')} (${fig.funded!.merchants} merchant${s(fig.funded!.merchants, '', 's')}) this month for ${h.money(fig.funded!.amount)}.`],
  ].filter(Boolean) as [string, string, string][];

  const myTasks = tasks.filter(t => !t.done).sort((a, b) => a.due.localeCompare(b.due)).slice(0, 6);
  const toggleTask = (id: string) => setSelTasks(prev => { const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const deleteSelTasks = () => { if (!selTasks.size || !confirm(`Delete ${selTasks.size} selected task${selTasks.size > 1 ? 's' : ''}? This cannot be undone.`)) return; S.tasks = S.tasks.filter((t: Task) => !selTasks.has(t.id)); setSelTasks(new Set()); crm.render(); };
  const deleteOneTask = (id: string) => { S.tasks = S.tasks.filter((t: Task) => t.id !== id); selTasks.delete(id); setSelTasks(new Set(selTasks)); crm.render(); };
  const none = { n: 0, v: 0 }, monthN = Object.values(fig.month).reduce((a, m) => a + m.n, 0);
  const byStage = S.stages.map((st: any) => ({ st, m: fig.month[st.id] ?? none })).filter((x: any) => x.st.type === 'open' || x.m.n);
  const maxV = Math.max(1, ...byStage.map((x: any) => x.m.v));
  const seeComm = canMoney(ses);
  const kpis = ([
    ['Pipeline value', h.short(fig.pipe.v), fig.pipe.n + ' approved deals not closed', '/deals'],
    ['New today', fig.new, 'new applications (Gmail / Jotform)', '/deals'],
    seeComm ? ['Funded this month', h.short(fig.funded!.amount), h.pl(fig.funded!.n, 'funding') + ', ' + h.pl(fig.funded!.merchants, 'merchant'), '/commissions'] : null,
    seeComm ? ['Commission this month', h.money(fig.funded!.commission), 'one figure per funding', '/commissions'] : null,
  ] as ([string, string | number, string, string] | null)[]).filter(Boolean) as [string, string | number, string, string][];

  return (
    <main className="view" aria-busy={(isFast && !fast.fresh) || undefined} style={isFast && !fast.fresh ? { opacity: 0.5 } : undefined}>
      <PageHead
        title={`${greet}, ${h.user(me).name.split(' ')[0]}`}
        sub={`Here is where the brokerage stands today. ${items.length} things need you.`}
        actions={<>{wait ? <span className="mute" role="status">Getting ready…</span> : null}<Link className="btn" href="/reports">Reports</Link></>}
        extra={<ScopeSeg crm={crm} mine={mine} onChange={setMine} />}
      />
      <div className="brief">
        <h2>Daily briefing</h2>
        <p>{fig.open} open deals worth {h.short(fig.pipe.v)}{seeComm ? <>, with {h.money(fig.weighted!)} in probability-weighted commission</> : null}. {fig.new} new applications and leads today.</p>
        <ul>
          {items.length ? items.map(([href, c, t]) => (
            <li key={t}><Link href={href}><span className={'dot ' + c} /><span>{t}</span></Link></li>
          )) : known ? <li className="mute">Nothing urgent. Nice.</li> : null}
          {known ? null : <li><TimelineNote /></li>}
        </ul>
      </div>
      <div className="grid g4" style={{ marginBottom: 14 }}>
        {kpis.map(([a, b, c, href]) => <Link key={a} href={href} className="card kpi" style={{ textDecoration: 'none', color: 'inherit', cursor: 'pointer' }}><small>{a}</small><b>{b}</b><span>{c}</span></Link>)}
        {canMoney(ses) ? <PsfCard money={h.money} /> : null}
      </div>
      <div className="split">
        <div className="grid">
          {(() => {
            const lname = (lid: string) => (S.lenders.find((l: any) => l.id === lid) || { name: lid || '—' }).name;
            const withR = fig.renewals.map((d: Deal) => ({ d, r: C.renewalOf(d) })).filter((x: any) => x.r);
            const snoozed = withR.filter((x: any) => x.r.nextCheckDate && x.r.nextCheckDays > 0);
            const notSnoozed = withR.filter((x: any) => !x.r.nextCheckDate || x.r.nextCheckDays <= 0);
            const upcoming = notSnoozed.filter((x: any) => x.r.days >= 0).sort((a: any, b: any) => a.r.days - b.r.days);
            const pastDue = notSnoozed.filter((x: any) => x.r.days < 0).sort((a: any, b: any) => a.r.days - b.r.days);
            const isPast = renP === 'past'; const isPending = renP === 'pending';
            const LIM = { day: 0, week: 7, month: 30, m3: 90, all: 100000, past: 0, pending: 0 } as const; const max = LIM[renP];
            const renRaw = isPast ? pastDue : isPending ? snoozed.sort((a: any, b: any) => a.r.nextCheckDays - b.r.nextCheckDays) : upcoming.filter((x: any) => x.r.days <= max);
            const ren = renSort === 'newest' ? [...renRaw].reverse() : renRaw;
            const n = (m: number) => upcoming.filter((x: any) => x.r.days <= m).length;
            const P: [typeof renP, string, number][] = [['day', 'Today', n(0)], ['week', 'This week', n(7)], ['month', 'This month', n(30)], ['m3', 'Next 3 months', n(90)], ['all', 'All upcoming', n(100000)], ['past', 'Past due', pastDue.length], ['pending', 'Pending', snoozed.length]];
            const saveRenewalDate = async (code: string, newDate: string) => {
              setRenewalSaving(true);
              try {
                const res = await fetch('/api/fundings/renewal-date', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, renewal_date: newDate }) });
                const j = await res.json();
                if (!res.ok) { alert(j.error || 'Could not update'); return; }
                setEditingRenewal(null);
                window.location.reload();
              } catch { alert('Network error'); } finally { setRenewalSaving(false); }
            };
            const saveSnooze = async (code: string, date: string, reason: string) => {
              setRenewalSaving(true);
              try {
                const res = await fetch('/api/fundings/renewal-date', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, next_check_date: date, next_check_reason: reason }) });
                const j = await res.json();
                if (!res.ok) { alert(j.error || 'Could not save'); return; }
                setSnoozingRenewal(null);
                window.location.reload();
              } catch { alert('Network error'); } finally { setRenewalSaving(false); }
            };
            const clearSnooze = async (code: string) => {
              setRenewalSaving(true);
              try {
                const res = await fetch('/api/fundings/renewal-date', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, next_check_date: '', next_check_reason: '' }) });
                if (!res.ok) { const j = await res.json(); alert(j.error || 'Could not clear'); return; }
                window.location.reload();
              } catch { alert('Network error'); } finally { setRenewalSaving(false); }
            };
            const tabTitle = isPast ? 'Past due renewals' : isPending ? 'Pending renewals' : 'Upcoming renewals';
            return (
              <div className="tw">
                <div style={{ padding: '14px 16px 6px', gap: 8, flexWrap: 'wrap' }} className="row">
                  <h2>{tabTitle} <span className="mute" style={{ fontWeight: 500 }}>{ren.length}</span></h2>
                  <span className="seg" style={{ marginLeft: 8 }}>{P.map(([k, t, c]) => <button key={k} className={renP === k ? 'on' : ''} onClick={() => setRenP(k)} style={k === 'past' && pastDue.length > 0 ? { color: '#ef4444' } : k === 'pending' && snoozed.length > 0 ? { color: '#f59e0b' } : undefined}>{t} · {c}</button>)}</span>
                  <button className="btn sm ghost" style={{ marginLeft: 'auto' }} onClick={() => setRenSort(s => s === 'oldest' ? 'newest' : 'oldest')}>{renSort === 'oldest' ? '↑ Oldest first' : '↓ Newest first'}</button>
                  <Link className="btn sm ghost" href="/nurture">Renewals →</Link>
                </div>
                <table className="stack">
                  <thead><tr><th>Deal</th><th>Renewal date</th><th className="num">{isPast ? 'Days overdue' : isPending ? 'Check in' : 'Days remaining'}</th><th>Funder</th><th>Owner</th>{(isPast || isPending) && <th>{isPending ? 'Reason' : 'Actions'}</th>}</tr></thead>
                  <tbody>
                    {ren.length ? ren.map(({ d, r }: any) => (
                      <tr key={d.id} className="lk" onClick={e => { if (!(e.target as HTMLElement).closest('a,button,select,input,textarea')) router.push(dealHref(d.id)); }}>
                        <td><div className="t1">{d.business}</div><div className="t2">{d.id}</div></td>
                        <td style={{ whiteSpace: 'nowrap' }}>{C.fdate(r.date)}</td>
                        <td className="num"><b style={{ color: isPast ? '#ef4444' : isPending ? '#f59e0b' : r.days <= 7 ? '#f59e0b' : undefined }}>{isPast ? Math.abs(r.days) + ' days' : isPending ? (r.nextCheckDays === 0 ? 'Today' : r.nextCheckDays + ' days') : r.days === 0 ? 'Today' : r.days + ' days'}</b></td>
                        <td>{lname(r.lender)}</td>
                        <td><Av crm={crm} id={d.owner} /></td>
                        {isPending && <td onClick={e => e.stopPropagation()}>
                          <span style={{ fontSize: 13 }}>{r.nextCheckReason || '—'}</span>
                          <button className="btn sm ghost" style={{ marginLeft: 8 }} disabled={wait || renewalSaving} onClick={() => clearSnooze(r.fundingCode)}>✕ Clear</button>
                        </td>}
                        {isPast && <td onClick={e => e.stopPropagation()}>
                          {editingRenewal === r.fundingCode ? (
                            <span className="row" style={{ gap: 4 }}>
                              <input type="date" defaultValue={new Date(r.date).toISOString().slice(0, 10)} style={{ fontSize: 13, padding: '2px 4px' }} onKeyDown={e => { if (e.key === 'Enter' && !wait) saveRenewalDate(r.fundingCode, (e.target as HTMLInputElement).value); if (e.key === 'Escape') setEditingRenewal(null); }} ref={focusOnce} disabled={renewalSaving} />
                              <button className="btn sm" disabled={wait || renewalSaving} onClick={e => { const inp = (e.target as HTMLElement).previousElementSibling as HTMLInputElement; saveRenewalDate(r.fundingCode, inp.value); }}>{renewalSaving ? '…' : 'Save'}</button>
                              <button className="btn sm ghost" onClick={() => setEditingRenewal(null)} disabled={renewalSaving}>✕</button>
                            </span>
                          ) : snoozingRenewal === r.fundingCode ? (
                            <span className="row" style={{ gap: 4, flexWrap: 'wrap' }}>
                              <input type="date" id={'snz-d-' + r.fundingCode} style={{ fontSize: 13, padding: '2px 4px' }} disabled={renewalSaving} />
                              <input type="text" id={'snz-r-' + r.fundingCode} placeholder="Reason (e.g. resubmit in 2 weeks)" style={{ fontSize: 13, padding: '2px 6px', minWidth: 180 }} disabled={renewalSaving} onKeyDown={e => { if (e.key === 'Enter' && !wait) { const dt = (document.getElementById('snz-d-' + r.fundingCode) as HTMLInputElement).value; if (!dt) { alert('Pick a date'); return; } saveSnooze(r.fundingCode, dt, (e.target as HTMLInputElement).value); } if (e.key === 'Escape') setSnoozingRenewal(null); }} />
                              <button className="btn sm" disabled={wait || renewalSaving} onClick={() => { const dt = (document.getElementById('snz-d-' + r.fundingCode) as HTMLInputElement).value; const rs = (document.getElementById('snz-r-' + r.fundingCode) as HTMLInputElement).value; if (!dt) { alert('Pick a date'); return; } saveSnooze(r.fundingCode, dt, rs); }}>{renewalSaving ? '…' : 'Snooze'}</button>
                              <button className="btn sm ghost" onClick={() => setSnoozingRenewal(null)} disabled={renewalSaving}>✕</button>
                            </span>
                          ) : (
                            <span className="row" style={{ gap: 4 }}>
                              <button className="btn sm ghost" onClick={() => setEditingRenewal(r.fundingCode)}>Set new date</button>
                              <button className="btn sm ghost" onClick={() => setSnoozingRenewal(r.fundingCode)} style={{ color: '#f59e0b' }}>Snooze</button>
                            </span>
                          )}
                        </td>}
                      </tr>
                    )) : <tr><td colSpan={(isPast || isPending) ? 6 : 5} className="empty">{isPast ? 'No past due renewals.' : isPending ? 'No pending renewals.' : 'No renewals ' + ({ day: 'today', week: 'in the next 7 days', month: 'in the next 30 days', m3: 'in the next 3 months', all: 'coming up', past: '', pending: '' } as const)[renP] + '.'}</td></tr>}
                  </tbody>
                </table>
              </div>
            );
          })()}
          <div className="card">
            <div className="hd"><h2>Pipeline by stage <span className="mute" style={{ fontWeight: 500 }}>{new Date().toLocaleString('en-US', { month: 'long', year: 'numeric' })} · {monthN} deals</span></h2><Link className="btn sm ghost" href="/deals?mode=board">Board →</Link></div>
            {byStage.map(({ st, m }: any) => {
              return (
                <Link key={st.id} href={`/deals?stage=${st.id}`} className="hbar" style={{ textDecoration: 'none', color: 'inherit', cursor: 'pointer' }}>
                  <span>{st.name} <span className="mute">{m.n}</span></span>
                  <span className="tr"><i style={{ width: `${(m.v / maxV) * 100}%` }} /></span>
                  <span className="num">{h.short(m.v)}</span>
                </Link>
              );
            })}
          </div>
        </div>
        <div className="grid">
          <div className="card">
            <div className="hd"><h2>Tasks</h2>{selTasks.size > 0 && <button className="btn sm" style={{ color: 'var(--bad)' }} onClick={deleteSelTasks}>Delete ({selTasks.size})</button>}<button className="btn sm" data-act="new-task" disabled={wait}>+ Add</button></div>
            <div className="list">{myTasks.length ? myTasks.map(t => {
              const due = h.parseDay(t.due), d = t.deal && h.deal(t.deal), late = !t.done && due < today;
              const checked = selTasks.has(t.id);
              return (
                <div key={t.id}>
                  <button className={'check' + (checked ? ' on' : '')} onClick={() => toggleTask(t.id)} disabled={wait} aria-label="Select">{checked ? '✓' : ''}</button>
                  <div style={{ flex: 1 }}>
                    <div className="t1">{t.title}</div>
                    <div className="t2">{d ? <><Link href={`/deals/${encodeURIComponent(d.id)}`}>{d.business}</Link> · </> : null}<span style={late ? { color: 'var(--bad)', fontWeight: 600 } : undefined}>{due < today + 86400000 && due >= today ? 'Today' : h.fdate(due)}</span></div>
                  </div>
                  <Av crm={crm} id={t.owner} />
                  <button className="btn sm ghost" onClick={() => deleteOneTask(t.id)} disabled={wait} aria-label="Delete task">✕</button>
                </div>
              );
            }) : <p className="mute">No open tasks.</p>}</div>
            <Link className="btn sm ghost" href="/tasks">All tasks →</Link>
          </div>
          <div className="card">
            <div className="hd"><h2>Newest leads</h2><Link className="btn sm ghost" href="/leads">Leads →</Link></div>
            <div className="list">
              {[...S.leads].sort((a: Lead, b: Lead) => b.created - a.created).slice(0, 5).map((l: any) => (
                <Link key={l.id} href="/leads" style={{ textDecoration: 'none', color: 'inherit' }}>
                  <div style={{ flex: 1 }}><div className="t1">{l.business}</div><div className="t2">{l.name} · {l.source} · {h.ago(l.created)}</div></div>
                  <StBadge s={l.status} />
                </Link>
              ))}
            </div>
          </div>
        </div>
      </div>
    </main>
  );
}
