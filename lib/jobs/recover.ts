/* eslint-disable @typescript-eslint/no-explicit-any */
// Recovery for sends that a stopped job left half-done. Gmail itself is the judge, so an email is
// never sent twice and never lost. No '@/' imports here, so the tests can load this file directly.

type Found = { id: string; threadId?: string } | null;
export const STUCK_MS = 10 * 60_000;

/**
 * Nurture merchants left with sending_step set for 15+ minutes (the job stopped during or right after the send):
 * found in Gmail Sent → count updated; not there → lock cleared, so the step goes out exactly once.
 */
export async function recoverSending(sb: any, ws: string, token: string, stuckMs = 15 * 60_000) {
  const out = { checked: 0, markedSent: 0, requeued: 0, errors: [] as string[] };
  const { data: stuck } = await sb.from('nurture_merchants').select('*').eq('workspace_id', ws)
    .not('sending_step', 'is', null)
    .lt('updated_at', new Date(Date.now() - stuckMs).toISOString()).limit(50);
  for (const m of (stuck || []) as any[]) {
    out.checked++;
    try {
      if (!m.email) {
        await sb.from('nurture_merchants').update({ sending_step: null, status: 'failed', next_action: 'No email address', next_send_at: null }).eq('id', m.id);
        continue;
      }
      const subject = m.extra?._sending_subject || '';
      const hit = await findSent(token, m.email, subject, Date.parse(m.updated_at) - 2 * 60_000);
      if (hit) {
        const at = new Date().toISOString();
        const ex = { ...(m.extra || {}) };
        delete ex._sending_subject;
        delete ex.tries;
        const steps = getStepCount(m);
        const nextSend = m.sending_step < steps ? calcNextFromMerchant(m) : null;
        await sb.from('nurture_merchants').update({
          emails_sent: m.sending_step, sending_step: null, gmail_thread_id: hit.threadId || m.gmail_thread_id,
          last_contact_at: at, next_send_at: nextSend,
          next_action: m.sending_step >= steps ? 'Last email sent: wait 3 days for a reply' : 'Sequence running: wait for a reply',
          extra: ex,
        }).eq('id', m.id);
        await sb.from('nurture_events').upsert({
          workspace_id: ws, merchant_id: m.id, gmail_message_id: hit.id, gmail_thread_id: hit.threadId ?? null,
          direction: 'out', subject: subject || `Step ${m.sending_step}`, occurred_at: at,
        }, { onConflict: 'workspace_id,gmail_message_id', ignoreDuplicates: true });
        out.markedSent++;
      } else {
        const ex = { ...(m.extra || {}) };
        delete ex._sending_subject;
        await sb.from('nurture_merchants').update({ sending_step: null, extra: ex }).eq('id', m.id);
        out.requeued++;
      }
    } catch (err) { out.errors.push(`${m.business}: ${(err as Error).message}`); }
  }
  return out;
}

async function findSent(token: string, to: string, subject: string, afterMs: number): Promise<Found> {
  const subjectClause = subject ? ` subject:"${subject.replace(/"/g, '')}"` : '';
  const qy = `in:sent to:${to}${subjectClause} after:${Math.floor(afterMs / 1000)}`;
  const r = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=1&q=${encodeURIComponent(qy)}`, {
    headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Gmail said: ${j?.error?.message || r.statusText}`);
  return j.messages?.[0] ? { id: j.messages[0].id, threadId: j.messages[0].threadId } : null;
}

// Minimal step count lookup for recovery (no server imports)
function getStepCount(m: any): number {
  const COUNTS: Record<string, number> = { offer: 6, statements: 8, renewal: 5, stage_docs: 7, stage_ona: 7, stage_review: 1, stage_accepted: 1, stage_funded: 5, lender_outreach: 5 };
  return COUNTS[m.sequence] || 6;
}

function calcNextFromMerchant(m: any): string | null {
  // A rough next_send_at for recovery: the actual engine recalculates on the next tick
  return null; // the engine's housekeeping/sendDue will set the correct value
}

/**
 * Lender document replies left "drafting" for 10+ minutes: a draft already in the lender's thread → marked
 * replied (and its task closed); no draft → back to open, so the next run writes it once.
 */
export async function recoverDrafting(sb: any, ws: string, findDraft: (threadId: string, afterMs: number) => Promise<Found>) {
  const out = { checked: 0, markedReplied: 0, reopened: 0, errors: [] as string[] };
  const { data: stuck } = await sb.from('stip_requests').select('*').eq('workspace_id', ws).eq('status', 'drafting')
    .lt('drafting_at', new Date(Date.now() - 10 * 60_000).toISOString()).limit(50);
  for (const s of (stuck || []) as any[]) {
    out.checked++;
    try {
      const hit = s.gmail_thread_id ? await findDraft(s.gmail_thread_id, Date.parse(s.drafting_at) - 2 * 60_000) : null;
      if (hit) {
        const at = new Date().toISOString();
        await sb.from('stip_requests').update({ status: 'replied', closed_at: at }).eq('id', s.id).eq('status', 'drafting');
        if (s.task_id) await sb.from('tasks').update({ done: true, done_at: at }).eq('id', s.task_id);
        out.markedReplied++;
      } else {
        await sb.from('stip_requests').update({ status: 'open', drafting_at: null }).eq('id', s.id).eq('status', 'drafting');
        out.reopened++;
      }
    } catch (err) { out.errors.push(`${s.subject}: ${(err as Error).message}`); }
  }
  return out;
}

/** Gmail lookups used by stip recovery. */
export function gmailFinders(token: string) {
  const get = async (path: string) => {
    const r = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`Gmail said: ${j?.error?.message || r.statusText}`);
    return j;
  };
  return {
    findSent: async (to: string, subject: string, afterMs: number): Promise<Found> => {
      const subjectClause = subject ? ` subject:"${subject.replace(/"/g, '')}"` : '';
      const qy = `in:sent to:${to}${subjectClause} after:${Math.floor(afterMs / 1000)}`;
      const j = await get(`messages?maxResults=1&q=${encodeURIComponent(qy)}`);
      return j.messages?.[0] ? { id: j.messages[0].id, threadId: j.messages[0].threadId } : null;
    },
    findDraft: async (threadId: string, afterMs: number): Promise<Found> => {
      const j = await get(`threads/${threadId}?format=minimal`);
      const d = ((j.messages || []) as any[]).find((x) => ((x.labelIds || []).includes('DRAFT') || (x.labelIds || []).includes('SENT')) && +x.internalDate >= afterMs);
      return d ? { id: d.id, threadId } : null;
    },
  };
}
