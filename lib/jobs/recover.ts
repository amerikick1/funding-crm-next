/* eslint-disable @typescript-eslint/no-explicit-any */
// Recovery for sends that a stopped job left half-done. Gmail itself is the judge, so an email is
// never sent twice and never lost. No '@/' imports here, so the tests can load this file directly.

type Found = { id: string; threadId?: string } | null;
export const STUCK_MS = 10 * 60_000;

// Why the sender stopped someone (status "stopped", the reason in next_action). The database does not allow "failed" for these people.
export const NO_EMAIL = 'No email address: add the email address', REFUSED = 'Gmail refused';
/** Finds them for the count in Settings; people stopped by hand or by their reply have another reason. */
export const STOPPED_BY_SENDER = `next_action.like.${REFUSED}*,next_action.like.No email address*`;

/**
 * Nurture merchants left with sending_step set for 15+ minutes (the job stopped during or right after the send):
 * found in Gmail Sent → saved like a normal send (afterSend, from the sender), so they go on with the next email;
 * not there twice, 15+ minutes apart (Gmail can be slow to show a new email) → lock cleared, so the step goes out once.
 * Gmail cannot be read → nothing changes, the next run looks again. Someone who replied, or was paused or stopped, gets no new date.
 */
export async function recoverSending(sb: any, ws: string, token: string, afterSend: (m: any, step: number, at: string, threadId?: string) => any, stuckMs = 15 * 60_000) {
  const out = { checked: 0, markedSent: 0, notFoundYet: 0, requeued: 0, errors: [] as string[] };
  const { data: stuck, error } = await sb.from('nurture_merchants').select('*').eq('workspace_id', ws)
    .not('sending_step', 'is', null)
    .lt('updated_at', new Date(Date.now() - stuckMs).toISOString()).limit(50);
  if (error) throw new Error(error.message);
  for (const m of (stuck || []) as any[]) {
    out.checked++;
    // Saved only when nobody changed this person since we read them (two timers can run at once). Every save moves updated_at.
    const save = async (values: any): Promise<boolean> => {
      const r = await sb.from('nurture_merchants').update(values).eq('id', m.id).eq('sending_step', m.sending_step).eq('updated_at', m.updated_at).select('id');
      if (r.error) throw new Error(r.error.message);
      return !!r.data?.length;
    };
    try {
      if (!m.email) {
        await save({ sending_step: null, next_send_at: null, ...(m.status === 'active' ? { status: 'stopped', next_action: NO_EMAIL } : {}) });
        continue;
      }
      const ex = { ...(m.extra || {}) }, subject = ex._sending_subject || '';
      // updated_at also moves when something else changes the person, so an older lock without a send time is searched from the start of the sequence
      const from = ex._sending_at || (subject && m.started_at) || m.updated_at;
      const hit = await findSent(token, m.email, subject, Date.parse(from) - 2 * 60_000);
      if (hit) {
        const at = new Date(ex._sending_at || m.updated_at).toISOString();
        const values = afterSend(m, m.sending_step, at, hit.threadId);
        if (m.status !== 'active') {
          values.next_send_at = null;
          delete values.next_action;
          if (m.last_contact_at && Date.parse(m.last_contact_at) > Date.parse(at)) delete values.last_contact_at; // their reply is newer
        }
        if (!(await save(values))) continue;
        await sb.from('nurture_events').upsert({
          workspace_id: ws, merchant_id: m.id, gmail_message_id: hit.id, gmail_thread_id: hit.threadId ?? null,
          direction: 'out', subject: subject || `Step ${m.sending_step}`, occurred_at: at,
        }, { onConflict: 'workspace_id,gmail_message_id', ignoreDuplicates: true });
        out.markedSent++;
      } else if (!ex._not_found_at) {
        if (await save({ extra: { ...ex, _not_found_at: new Date().toISOString() } })) out.notFoundYet++;
      } else {
        for (const k of ['_sending_subject', '_sending_at', '_not_found_at']) delete ex[k];
        if (await save({ sending_step: null, extra: ex })) out.requeued++;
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
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new Error(`Gmail said: ${j?.error?.message || r.statusText}`);
  if (!j || typeof j !== 'object') throw new Error('Gmail gave an answer we could not read'); // never the same as "not sent"
  return j.messages?.[0] ? { id: j.messages[0].id, threadId: j.messages[0].threadId } : null;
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
