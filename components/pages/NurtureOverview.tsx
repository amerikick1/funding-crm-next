'use client';
/* eslint-disable @typescript-eslint/no-explicit-any */
// Nurture Sequence overview: one card per automation (like GHL Automations). Each opens its own page.
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { PageHead } from '@/components/crm/ui';
import { useSession } from '@/components/auth/SessionProvider';
import { isGlobal } from '@/lib/crm/access';

const ITEMS = [
  { href: '/nurture/offer', seq: 'offer', title: 'Offer follow-up', sub: 'Merchants who had an offer but did not fund' },
  { href: '/nurture/statements', seq: 'statements', title: 'Get bank statements', sub: '7 groups of merchants without recent statements' },
  { href: '/nurture/stages?grp=stage_docs', seq: 'stage_docs', title: 'Missing Bank Statements', sub: 'Deals waiting for documents · added by themselves' },
  { href: '/nurture/stages?grp=stage_ona', seq: 'stage_ona', title: 'Offer Not Accepted', sub: 'Added by themselves' },
  { href: '/nurture/stages?grp=stage_review', seq: 'stage_review', title: 'In Underwriting', sub: 'Deals submitted or under review · added by themselves' },
  { href: '/nurture/stages?grp=stage_accepted', seq: 'stage_accepted', title: 'Offer Accepted', sub: 'Until the deal is funded · added by themselves' },
  { href: '/nurture/stages?grp=stage_funded', seq: 'stage_funded', title: 'Funded', sub: 'Added by themselves' },
  { href: '/nurture/renewal', seq: 'renewal', title: 'Renewal follow-up', sub: 'Funded merchants at their renewal date (50% of the term) · added by themselves' },
  { href: '/nurture/lender-outreach', seq: 'lender_outreach', title: 'New Lender Outreach', sub: 'Lenders you have never submitted to' },
  // Copied from Spark's MCA WEB LEADS automation: 9 emails, day 0 to day 17 (Alex, 1/2/27). No sequence stats: seq is empty.
  { href: '/nurture/w/4aa0a677-8a65-475a-b4fc-97d20581f1ad', seq: '', title: 'MCA FB & WEB LEADS', sub: 'Facebook and website leads · 9 emails over 17 days (copied from Spark)' },
];

/** Sequence emails On/Off, for Global Admins (the server checks it too). Asks first, with a fresh count of who is waiting. */
function SequenceSwitch() {
  const [on, setOn] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const ask = async (init?: RequestInit) => {
    const r = await fetch(init ? '/api/nurture' : '/api/nurture?only=switch', { cache: 'no-store', ...init });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j?.error || `Error ${r.status}`);
    return j;
  };
  useEffect(() => { ask().then((j) => setOn(j.on)).catch((e) => setErr((e as Error).message)); }, []);
  const change = async () => {
    setBusy(true); setErr('');
    try {
      const now = await ask(); // fresh, just before asking
      if (typeof now.on !== 'boolean' || typeof now.waiting !== 'number') throw new Error('Could not count the people who are waiting. Nothing was changed.');
      setOn(now.on);
      if (now.on !== on) throw new Error(`Someone else already turned sequence emails ${now.on ? 'on' : 'off'}.`);
      const people = `${now.waiting} ${now.waiting === 1 ? 'person is' : 'people are'} waiting for an overdue email.`;
      if (!confirm(now.on
        ? `Turn sequence emails OFF?\n\n${people} Nothing is sent until you turn them on again, and everyone keeps their place.\n\nEmail Workflows are not affected.`
        : `Turn sequence emails ON?\n\n${people} Each person gets one email, then the normal days before the next.\n\nEmail Workflows are not affected.`)) return;
      await ask({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'settings', send_enabled: !now.on }) });
      setOn(!now.on);
    } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <div className="card" style={{ maxWidth: 900, margin: '0 0 12px', padding: '14px 20px' }}>
      <div className="row" style={{ alignItems: 'center', gap: 12 }}>
        <div style={{ flex: 1 }}>
          <b>Sequence emails are {on === null ? '…' : <span style={{ color: on ? 'var(--good)' : 'var(--bad)' }}>{on ? 'ON' : 'OFF'}</span>}</b>
          <div className="mute" style={{ fontSize: 13, marginTop: 2 }}>Email Workflows are separate and are not affected.</div>
        </div>
        <button className={'btn' + (on === false ? ' pri' : '')} disabled={busy || on === null} onClick={change}>{busy ? 'Working…' : on ? 'Turn off' : 'Turn on'}</button>
      </div>
      {err ? <div className="alert warn" role="alert" style={{ marginTop: 10 }}><span>{err}</span></div> : null}
    </div>
  );
}

export function NurtureOverview() {
  const session = useSession();
  const [data, setData] = useState<any>(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get('seq') === 'statements') { window.location.replace('/nurture/statements'); return; } // old links
    fetch('/api/nurture', { cache: 'no-store' }).then(async (r) => { const j = await r.json().catch(() => ({})); if (r.ok) setData(j); else setErr(j?.error || `Error ${r.status}`); });
  }, []);
  return (
    <main className="view">
      <PageHead crumb="Nurture Sequence" title="Nurture Sequence" sub="Email Workflows send nothing before you press Approve. Stage emails are different: they start by themselves when sequence emails are ON." />
      {err ? <div className="alert warn" role="alert"><span>{err}</span></div> : null}
      {isGlobal(session) ? <SequenceSwitch /> : null}
      {data?.missingEmail?.length > 0 && (
        <div className="alert warn" style={{ maxWidth: 900, flexDirection: 'column', alignItems: 'stretch' }}>
          <div style={{ fontWeight: 600, fontSize: 15, marginBottom: 8, color: 'var(--warn)' }}>
            {data.missingEmail.length} deal{data.missingEmail.length > 1 ? 's' : ''} can&apos;t be enrolled &mdash; no email on file
          </div>
          <div style={{ display: 'grid', gap: 6 }}>
            {(data.missingEmail as any[]).map((d: any) => (
              <Link key={d.id} href={`/deals/${d.code}`} className="row" style={{ gap: 10, alignItems: 'center', fontSize: 14, textDecoration: 'none', color: 'inherit', padding: '4px 0', borderRadius: 6 }}>
                <span style={{ fontWeight: 500, color: 'var(--acc)' }}>{d.code}</span>
                <span style={{ flex: 1 }}>{d.business}{d.contact_name ? ` \u00b7 ${d.contact_name}` : ''}</span>
                <span className="badge" style={{ fontSize: 12 }}>{d.stage}</span>
                <span className="mute" style={{ fontSize: 12 }}>&rarr; {d.sequence}</span>
              </Link>
            ))}
          </div>
          <div className="mute" style={{ fontSize: 12, marginTop: 8 }}>Add an email to these deals and they&apos;ll be enrolled automatically on the next run.</div>
        </div>
      )}
      <div style={{ display: 'grid', gap: 12, maxWidth: 900 }}>
        {ITEMS.map((it) => {
          const st = it.seq ? data?.stats?.[it.seq] : null;
          return (
            <Link key={it.href} href={it.href} className="card" style={{ margin: 0, padding: '18px 20px', display: 'flex', alignItems: 'center', gap: 14, textDecoration: 'none', color: 'inherit' }}>
              <div style={{ flex: 1 }}>
                <div style={{ fontSize: 18, fontWeight: 600 }}>{it.title}</div>
                <div className="mute" style={{ marginTop: 4 }}>{it.sub}{st ? ` · ${st.eligible} eligible merchants` : ''}</div>
                {data?.plans?.[it.seq] ? <div className="mute" style={{ marginTop: 2 }}>{data.plans[it.seq]}</div> : null}
                {st ? <div className="row" style={{ gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
                  <span className="badge">{st.active} active</span><span className="badge">{st.sent} emails sent</span><span className="badge">{st.replies} replies</span>
                </div> : !err && it.seq ? <div className="row" style={{ gap: 6, marginTop: 8, alignItems: 'center' }}>
                  <span className="spinner" /><span className="mute" style={{ fontSize: 13 }}>Loading merchants…</span>
                  <span className="skel" style={{ width: 70, height: 18 }} /><span className="skel" style={{ width: 90, height: 18 }} /><span className="skel" style={{ width: 70, height: 18 }} />
                </div> : null}
              </div>
              <span aria-hidden style={{ fontSize: 22 }}>›</span>
            </Link>
          );
        })}
      </div>
    </main>
  );
}
