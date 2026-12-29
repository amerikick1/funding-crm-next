/* eslint-disable @typescript-eslint/no-explicit-any */
import { NextResponse } from 'next/server';
import { ownerContext } from '@/lib/google/server';
import { isRegression } from '@/lib/google/mapping';

export const maxDuration = 120;

const key = (x: string) => String(x || '').toLowerCase().replace(/&/g, ' and ').replace(/\b(llc|l l c|inc|incorporated|corp|corporation|co|company|ltd|pc|pllc|the|dba)\b|[^a-z0-9]/g, '');
const stamp = (t: number | string) => new Date(t).toLocaleString('en-US', { timeZone: 'America/New_York', month: '2-digit', day: '2-digit', year: '2-digit', hour: 'numeric', minute: '2-digit' }).replace(',', '');
const db = (sb: unknown) => sb as any;

type RepairItem = {
  suggestionId: string;
  gmailMessageId: string;
  kind: string;
  subject: string;
  from: string;
  payloadLender: string | null;
  payloadStatus: string | null;
  payloadDate: string | null;
  payloadNote: string | null;
  matchedDeal: { code: string; business: string; id: string } | null;
  matchedLender: { name: string; id: string } | null;
  submission: { id: string; status: string; sentProof: any; gmailStatus: string | null; notePreview: string } | null;
  action: string;
  reason: string;
  update?: Record<string, any>;
};

export async function POST(req: Request) {
  try {
    const ctx = await ownerContext();
    const body = await req.json().catch(() => ({}));
    const dryRun = body.mode !== 'repair';
    const sb = ctx.sb, ws = ctx.ws;

    // load deals and lenders
    const deals = ((await db(sb).from('deals').select('id, code, business, extra').eq('workspace_id', ws).order('created_at', { ascending: false }).limit(3000)).data || []) as any[];
    const lenders = ((await db(sb).from('lenders').select('id, code, name, email').eq('workspace_id', ws)).data || []) as any[];

    // load pending suggestions with deal_id IS NULL
    const { data: pending, error } = await db(sb).from('email_suggestions')
      .select('id, gmail_message_id, email_subject, email_from, payload, created_at')
      .eq('workspace_id', ws).eq('status', 'pending').is('deal_id', null)
      .order('created_at', { ascending: true }).limit(500);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });

    const items: RepairItem[] = [];
    const stats = { total: 0, matched: 0, repaired: 0, skipped: 0, ambiguous: 0, noSubmission: 0, alreadySet: 0, errors: 0 };

    for (const row of pending || []) {
      stats.total++;
      const p = row.payload || {};
      const pKind: string = p.kind || 'other';
      if (pKind !== 'submission_sent' && pKind !== 'lender_reply') {
        items.push({ suggestionId: row.id, gmailMessageId: row.gmail_message_id, kind: pKind, subject: row.email_subject, from: row.email_from, payloadLender: p.lender, payloadStatus: p.status, payloadDate: p.date, payloadNote: p.note, matchedDeal: null, matchedLender: null, submission: null, action: 'skip', reason: `kind "${pKind}" not repairable` });
        stats.skipped++;
        continue;
      }

      // extract business name from subject
      const subj = (row.email_subject || '').replace(/^(re|fw[d]?)\s*:\s*/gi, '');
      const patterns = [
        /^New submission:\s*(.+?)(?:\s*-\s*\$[\d,.]+[KkMm]?\s*$|\s*$)/,
        /^Application (?:for|Declined\s*-\s*\d+\s*-\s*)(.+?)(?:\s+has been|\s*-\s*[A-Z]|\s*$)/i,
        /^(?:Decline|Missing Docs)\s+(?:for\s+)?(.+?)$/i,
        /^Submission (?:DECLINED|Received)\s*[–-]\s*(.+?)$/i,
        /^(.+?)\s*-\s*\d{6}\s+Submission\s+Received$/i,
        /^(?:CFGMS Submission Not Accepted|Application ineligible)\s*[-:]\s*(.+?)(?:\s*-\s*Lendini)?$/i,
        /^Greenbox Capital\s*-\s*Submission\s*#\d+\s*-\s*(.+?)(?:\s*$)/i,
      ];
      let bizName = '';
      for (const re of patterns) { const m = subj.match(re); if (m) { bizName = m[1].trim(); break; } }
      if (!bizName) bizName = subj.replace(/\s*-\s*\$[\d,.]+[KkMm]?\s*$/i, '').trim();

      // match deal by normalized business name
      const bk = key(bizName);
      const matchedDeals = bk ? deals.filter((d: any) => key(d.business) === bk || (d.extra?.dba && key(d.extra.dba) === bk)) : [];

      if (matchedDeals.length === 0) {
        items.push({ suggestionId: row.id, gmailMessageId: row.gmail_message_id, kind: pKind, subject: row.email_subject, from: row.email_from, payloadLender: p.lender, payloadStatus: p.status, payloadDate: p.date, payloadNote: p.note, matchedDeal: null, matchedLender: null, submission: null, action: 'skip', reason: `no deal matches "${bizName}"` });
        stats.skipped++;
        continue;
      }
      if (matchedDeals.length > 1) {
        items.push({ suggestionId: row.id, gmailMessageId: row.gmail_message_id, kind: pKind, subject: row.email_subject, from: row.email_from, payloadLender: p.lender, payloadStatus: p.status, payloadDate: p.date, payloadNote: p.note, matchedDeal: null, matchedLender: null, submission: null, action: 'skip', reason: `ambiguous: ${matchedDeals.length} deals match "${bizName}" (${matchedDeals.map((d: any) => d.code).join(', ')})` });
        stats.ambiguous++;
        continue;
      }

      const deal = matchedDeals[0];

      // match lender
      const pLender = p.lender || '';
      let lender = pLender ? lenders.find((l: any) => l.name === pLender) || lenders.find((l: any) => key(l.name) === key(pLender)) : null;
      if (!lender) {
        items.push({ suggestionId: row.id, gmailMessageId: row.gmail_message_id, kind: pKind, subject: row.email_subject, from: row.email_from, payloadLender: p.lender, payloadStatus: p.status, payloadDate: p.date, payloadNote: p.note, matchedDeal: { code: deal.code, business: deal.business, id: deal.id }, matchedLender: null, submission: null, action: 'skip', reason: `lender "${pLender}" not found in CRM` });
        stats.skipped++;
        continue;
      }

      // find submission
      const { data: subs } = await db(sb).from('submissions').select('id, status, note, submitted_at, extra').eq('deal_id', deal.id).eq('lender_id', lender.id).order('submitted_at', { ascending: false }).limit(1);
      const s = subs?.[0];
      if (!s) {
        items.push({ suggestionId: row.id, gmailMessageId: row.gmail_message_id, kind: pKind, subject: row.email_subject, from: row.email_from, payloadLender: p.lender, payloadStatus: p.status, payloadDate: p.date, payloadNote: p.note, matchedDeal: { code: deal.code, business: deal.business, id: deal.id }, matchedLender: { name: lender.name, id: lender.id }, submission: null, action: 'skip', reason: 'no submission row for this deal+lender' });
        stats.noSubmission++;
        continue;
      }

      const ex = { ...(s.extra || {}) };
      const item: RepairItem = {
        suggestionId: row.id, gmailMessageId: row.gmail_message_id, kind: pKind, subject: row.email_subject, from: row.email_from,
        payloadLender: p.lender, payloadStatus: p.status, payloadDate: p.date, payloadNote: p.note,
        matchedDeal: { code: deal.code, business: deal.business, id: deal.id },
        matchedLender: { name: lender.name, id: lender.id },
        submission: { id: s.id, status: s.status, sentProof: ex.sentProof || null, gmailStatus: ex.gmailStatus || null, notePreview: (s.note || '').slice(0, 120) },
        action: 'skip', reason: '',
      };

      const emailDate = p.date ? new Date(p.date).getTime() : 0;
      const line = `${stamp(emailDate || Date.now())} — ${String(p.note || row.email_subject).slice(0, 400)} (Gmail)`;
      const noteHasLine = (s.note || '').includes(line);

      const isFinal = (st: string) => st === 'Approved' || st === 'Declined';

      if (pKind === 'submission_sent') {
        if (ex.sentProof) {
          item.action = 'skip'; item.reason = 'sentProof already set (manual or previous)';
          stats.alreadySet++;
        } else {
          const upd: any = { extra: { ...ex, sentProof: { id: row.gmail_message_id, thread: null, at: emailDate }, gmailAt: emailDate } };
          if (!noteHasLine) upd.note = (s.note ? s.note + '\n' : '') + line;
          item.action = 'repair'; item.reason = 'set sentProof'; item.update = upd;
          stats.matched++;
        }
      } else if (pKind === 'lender_reply') {
        const status = p.status;
        if (ex.gmailStatus && isFinal(ex.gmailStatus)) {
          item.action = 'skip'; item.reason = `gmailStatus already final ("${ex.gmailStatus}"), not overwriting`;
          stats.alreadySet++;
        } else if (ex.gmailStatus && ex.gmailStatus === status) {
          item.action = 'skip'; item.reason = `gmailStatus already "${status}"`;
          stats.alreadySet++;
        } else if (isFinal(s.status) && status !== s.status) {
          item.action = 'skip'; item.reason = `submission already final ("${s.status}"), not changing to "${status}"`;
          stats.skipped++;
        } else if (status && isRegression(s.status, status)) {
          item.action = 'skip'; item.reason = `would downgrade status "${s.status}" → "${status}"`;
          stats.skipped++;
        } else {
          const upd: any = { extra: { ...ex } };
          if (emailDate) upd.extra.gmailAt = emailDate;
          if (status && !isRegression(s.status, status) && s.status !== status) {
            upd.status = status;
            upd.extra.gmailStatus = status;
          } else if (status && !ex.gmailStatus) {
            upd.extra.gmailStatus = status;
          }
          if (!noteHasLine) upd.note = (s.note ? s.note + '\n' : '') + line;
          item.action = 'repair';
          item.reason = status && s.status !== status && !isRegression(s.status, status) ? `${s.status} → ${status}` : 'add note + gmailStatus';
          item.update = upd;
          stats.matched++;
        }
      }

      items.push(item);
    }

    // Phase 2: apply repairs (only when mode=repair)
    if (!dryRun) {
      for (const item of items) {
        if (item.action !== 'repair' || !item.update || !item.submission) continue;
        try {
          // re-read the submission to avoid stale snapshots when multiple emails target the same deal+lender
          const { data: freshRows } = await db(sb).from('submissions').select('id, status, note, extra').eq('id', item.submission.id).limit(1);
          const fresh = freshRows?.[0];
          if (!fresh) { item.action = 'error'; item.reason = 'submission disappeared'; stats.errors++; continue; }
          const freshEx = { ...(fresh.extra || {}) };
          // re-check sentProof
          if (item.kind === 'submission_sent' && freshEx.sentProof) {
            item.action = 'skip'; item.reason = 'sentProof already set (by earlier repair in this batch)'; stats.matched--; stats.alreadySet++; continue;
          }
          // re-check final status
          if (item.kind === 'lender_reply' && freshEx.gmailStatus && (freshEx.gmailStatus === 'Approved' || freshEx.gmailStatus === 'Declined')) {
            item.action = 'skip'; item.reason = `gmailStatus already final ("${freshEx.gmailStatus}") after earlier repair`; stats.matched--; stats.alreadySet++; continue;
          }
          // rebuild the update from fresh data
          const upd: any = { extra: { ...freshEx } };
          if (item.update!.extra?.sentProof) upd.extra.sentProof = item.update!.extra.sentProof;
          if (item.update!.extra?.gmailAt) upd.extra.gmailAt = item.update!.extra.gmailAt;
          if (item.update!.extra?.gmailStatus) upd.extra.gmailStatus = item.update!.extra.gmailStatus;
          if (item.update!.extra?.gmail) upd.extra.gmail = item.update!.extra.gmail;
          if (item.update!.status && !isRegression(fresh.status, item.update!.status)) upd.status = item.update!.status;
          // append note line to the FRESH note, not the stale snapshot
          const emailDate = item.payloadDate ? new Date(item.payloadDate).getTime() : 0;
          const line = `${stamp(emailDate || Date.now())} — ${String(item.payloadNote || item.subject).slice(0, 400)} (Gmail)`;
          if (!(fresh.note || '').includes(line)) upd.note = (fresh.note ? fresh.note + '\n' : '') + line;

          const { error: subErr } = await db(sb).from('submissions').update(upd).eq('id', item.submission.id);
          if (subErr) { item.action = 'error'; item.reason = `submission update failed: ${subErr.message}`; stats.errors++; continue; }
          const { error: sugErr } = await db(sb).from('email_suggestions')
            .update({ deal_id: item.matchedDeal!.id, status: 'approved', decided_at: new Date().toISOString(), updated_at: new Date().toISOString() })
            .eq('id', item.suggestionId).eq('status', 'pending');
          if (sugErr) { item.action = 'error'; item.reason = `suggestion update failed: ${sugErr.message}`; stats.errors++; continue; }
          stats.repaired++;
        } catch (e) { item.action = 'error'; item.reason = (e as Error).message; stats.errors++; }
      }
    }

    // check: does approving email_suggestions trigger anything?
    const sideEffects = {
      approvedTriggersWorkflow: false,
      note: 'Changing email_suggestions.status to "approved" only marks the row as decided. No triggers, webhooks, or downstream workflows fire on this change.',
    };

    return NextResponse.json({
      mode: dryRun ? 'dry-run' : 'repair',
      stats,
      sideEffects,
      items: items.map(({ update, ...rest }) => ({ ...rest, updateKeys: update ? Object.keys(update) : [] })),
    });
  } catch (e: any) {
    return NextResponse.json({ error: e.message || 'Unknown error' }, { status: e.status || 500 });
  }
}
