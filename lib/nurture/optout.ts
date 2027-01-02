/* eslint-disable @typescript-eslint/no-explicit-any */
// Someone said "stop" or "not interested": every nurture sequence and Email Workflow of that address ends, for good.
// The record is the status "opted_out" that was already there, on nurture_merchants and email_workflow_people. The database
// refuses such an address in every Email Workflow (email_workflow_blocked); the sequences and imports ask here.
import type { Refusal } from '@/lib/email/refusal';

const must = <T,>(r: { data: T; error: any }, what: string): T => { if (r.error) throw new Error(`${what}: ${r.error.message}`); return r.data; };
const clean = (email: unknown) => String(email || '').trim().toLowerCase();
const digits = (s: unknown) => String(s || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
/** The real reason. On nurture_merchants.excluded_reason, and on email_workflow_people.note. */
export const WHY: Record<Refusal, string> = { stop: 'Opted out by email reply: asked to stop', not_interested: 'Opted out by email reply: not interested' };
export const WHY_WORKFLOW: Record<Refusal, string> = { stop: 'Asked us to stop emailing', not_interested: 'Not interested' };
const TABLES = ['nurture_merchants', 'email_workflow_people'] as const;
// these had already ended, so they keep how they ended
const ENDED = ['completed', 'stopped', 'excluded', 'finished', 'removed'];

/** The address an email really came from: the one in <...>, never one in the name. */
export const senderOf = (from: string) => clean((String(from || '').match(/<([^<>]+)>\s*$/)?.[1] || String(from || '')).match(/[\w.+'-]+@[\w-]+(\.[\w-]+)+/)?.[0]);

/** Everyone who opted out, in a sequence or in an Email Workflow. */
export async function optedOut(sb: any, ws: string): Promise<Set<string>> {
  const all = new Set<string>();
  for (const table of TABLES) for (let from = 0; ; from += 1000) { // Supabase gives at most 1,000 rows at a time
    const rows = must(await sb.from(table).select('id, email').eq('workspace_id', ws).eq('status', 'opted_out').order('id').range(from, from + 999), 'opted out') as any[];
    for (const r of rows) all.add(clean(r.email));
    if (rows.length < 1000) break;
  }
  return all;
}
const records = async (sb: any, ws: string, email: string): Promise<{ status: string; why: string }[]> => {
  const [m, p] = [must(await sb.from(TABLES[0]).select('status, excluded_reason').eq('workspace_id', ws).in('email', [...new Set([email, clean(email)])]).eq('status', 'opted_out'), 'opted out') as any[],
    must(await sb.from(TABLES[1]).select('status, note').eq('workspace_id', ws).eq('email', clean(email)).eq('status', 'opted_out'), 'opted out') as any[]];
  return [...m.map((r) => ({ status: r.status, why: r.excluded_reason || '' })), ...p.map((r) => ({ status: r.status, why: r.note || '' }))];
};
export const isOptedOut = async (sb: any, ws: string, email: string) => (await records(sb, ws, email)).length > 0;
/** They asked us to stop, so not only "not interested". Before the reason was saved, an opt-out was always a "stop". */
export const saidStop = async (sb: any, ws: string, email: string) => (await records(sb, ws, email)).some((r) => r.why === WHY_WORKFLOW.stop || (/opted out/i.test(r.why) && r.why !== WHY.not_interested));

const like = (s: string) => s.replace(/[\\%_]/g, '\\$&');
const rowsOf = async (sb: any, ws: string, email: string) => ({
  merchants: (must(await sb.from('nurture_merchants').select('id, email, status, phone, excluded_reason').eq('workspace_id', ws).ilike('email', like(email)), 'sequences') as any[]).filter((r) => clean(r.email) === email),
  people: must(await sb.from('email_workflow_people').select('id, status, phone, note, workflow_id, step_id').eq('workspace_id', ws).eq('email', email), 'workflows') as any[],
});
const noteHistory = async (sb: any, ws: string, people: any[], kind: string, detail: string) => {
  if (people.length) must(await sb.from('email_workflow_history').insert(people.map((p) => ({ workspace_id: ws, workflow_id: p.workflow_id, person_id: p.id, step_id: p.step_id ?? null, kind, detail }))), 'workflow history');
};

/**
 * Ends everything for this address, then deletes their row in contacts. Safe to run again: what is done stays done.
 * Order: opt-out saved, looked up again, only then the contact. Anything that fails stops here with an error.
 * Never touches deals, leads, lenders, documents or history. answered = the sequence row they replied to.
 */
export async function optOut(sb: any, ws: string, from: string, why: Refusal, answered?: string): Promise<{ workflows: number; contacts: number }> {
  const email = clean(from), { merchants, people } = await rowsOf(sb, ws, email);
  const has = [...merchants, ...people].some((r) => r.status === 'opted_out');
  const ends = (r: any) => r.status !== 'opted_out' && (r.id === answered || !ENDED.includes(r.status));
  // nothing is running any more: the ended rows hold the opt-out, so nobody adds this address again
  const open = [...merchants, ...people].some(ends), pick = (r: any) => (open || has ? ends(r) : r.status !== 'opted_out');
  const ms = merchants.filter(pick), ps = people.filter(pick);
  if (ms.length) must(await sb.from('nurture_merchants').update({ status: 'opted_out', excluded_reason: WHY[why], next_send_at: null, next_action: why === 'stop' ? 'Do not contact: asked to stop' : 'Do not email: not interested' }).eq('workspace_id', ws).in('id', ms.map((r) => r.id)), 'opt-out');
  if (ps.length) {
    must(await sb.from('email_workflow_people').update({ status: 'opted_out', note: WHY_WORKFLOW[why], updated_at: new Date().toISOString() }).eq('workspace_id', ws).in('id', ps.map((r) => r.id)), 'opt-out');
    await noteHistory(sb, ws, ps, 'opted_out', WHY_WORKFLOW[why]);
  }
  if (why === 'stop') {
    // "not interested" before and "stop" now: the stronger reason counts
    const m = merchants.filter((r) => r.status === 'opted_out' && r.excluded_reason === WHY.not_interested), p = people.filter((r) => r.status === 'opted_out' && r.note === WHY_WORKFLOW.not_interested);
    if (m.length) must(await sb.from('nurture_merchants').update({ excluded_reason: WHY.stop }).eq('workspace_id', ws).in('id', m.map((r) => r.id)), 'opt-out');
    if (p.length) must(await sb.from('email_workflow_people').update({ note: WHY_WORKFLOW.stop }).eq('workspace_id', ws).in('id', p.map((r) => r.id)), 'opt-out');
    for (const phone of new Set([...merchants, ...people].map((r) => digits(r.phone)).filter((x) => x.length === 10)))
      must(await sb.from('do_not_call').upsert({ workspace_id: ws, phone }, { onConflict: 'workspace_id,phone', ignoreDuplicates: true }), 'do not call');
  }
  const now = await rowsOf(sb, ws, email);
  if (![...now.merchants, ...now.people].some((r) => r.status === 'opted_out')) throw new Error(`the opt-out of ${email} was not saved`);
  return { workflows: ps.length, contacts: await deleteContacts(sb, ws, email, why) };
}

/** Only rows of `contacts`, in this workspace, with exactly this address (capitals and spaces around it do not matter). */
async function deleteContacts(sb: any, ws: string, email: string, why: Refusal) {
  const near = must(await sb.from('contacts').select('id, code, name, email').eq('workspace_id', ws).ilike('email', `%${like(email)}%`), 'contacts') as any[];
  let n = 0;
  for (const c of near.filter((x) => clean(x.email) === email)) {
    const gone = must(await sb.from('contacts').delete().eq('workspace_id', ws).eq('id', c.id).eq('email', c.email).select('id'), 'delete contact') as any[];
    if (!gone.length) continue; // changed or deleted by someone else meanwhile
    n++;
    const line = { workspace_id: ws, code: `optout:${c.id}`, entity: 'contact', entity_id: c.id, action: `Contact ${c.name || ''} (${email}) deleted automatically: ${WHY[why].split(': ')[1]}` };
    const save = () => sb.from('audit_log').upsert(line, { onConflict: 'workspace_id,code', ignoreDuplicates: true });
    if ((await save()).error) must(await save(), `${line.action}, but this is not in the audit log`);
  }
  return n;
}

/** Not clear what they want: their other emails wait until a person has read the reply. Nothing is deleted, Resume starts them again. */
export async function pauseAll(sb: any, ws: string, from: string, answered?: string) {
  const { merchants, people } = await rowsOf(sb, ws, clean(from)), note = 'Paused: read their reply first';
  const on = (r: any) => r.status === 'active' && r.id !== answered, ms = merchants.filter(on), ps = people.filter(on);
  if (ms.length) must(await sb.from('nurture_merchants').update({ status: 'paused', next_action: note, next_send_at: null }).eq('workspace_id', ws).eq('status', 'active').in('id', ms.map((r) => r.id)), 'pause');
  if (ps.length) {
    must(await sb.from('email_workflow_people').update({ status: 'paused', note, updated_at: new Date().toISOString() }).eq('workspace_id', ws).eq('status', 'active').in('id', ps.map((r) => r.id)), 'pause');
    await noteHistory(sb, ws, ps, 'paused', note);
  }
}
