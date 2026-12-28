/* eslint-disable @typescript-eslint/no-explicit-any */
import { createClient } from '@/lib/supabase/server';

export async function POST(req: Request) {
  try {
    const sb = await createClient();
    const { data: { user } } = await sb.auth.getUser();
    if (!user) return Response.json({ error: 'Please log in again.' }, { status: 401 });
    const b = await req.json().catch(() => ({}));
    const code = String(b.code || '');
    if (!code) return Response.json({ error: 'Which funding?' }, { status: 400 });
    const { data: mem } = await sb.from('members').select('id, name, role, workspace_id').eq('user_id', user.id).eq('active', true).limit(1).single();
    if (!mem || mem.role !== 'owner') return Response.json({ error: 'Only an owner can change renewal dates.' }, { status: 403 });
    const { data: f } = await (sb as any).from('fundings').select('id, code, renewal_date, deal_id, extra').eq('workspace_id', mem.workspace_id).eq('code', code).single();
    if (!f) return Response.json({ error: `Funding ${code} not found.` }, { status: 404 });
    const isSnooze = 'next_check_date' in b;
    if (isSnooze) {
      const ncd = String(b.next_check_date || '');
      const ncr = String(b.next_check_reason || '');
      const extra = { ...(f.extra || {}) };
      if (ncd) { extra.nextCheckDate = ncd; extra.nextCheckReason = ncr; }
      else { delete extra.nextCheckDate; delete extra.nextCheckReason; }
      const { error } = await (sb as any).from('fundings').update({ extra, updated_at: new Date().toISOString() }).eq('id', f.id);
      if (error) return Response.json({ error: error.message }, { status: 400 });
      const body = ncd ? `Renewal snoozed until ${ncd}: ${ncr || 'no reason'} (by ${mem.name})` : `Renewal snooze cleared (by ${mem.name})`;
      await sb.from('activities').insert({ workspace_id: mem.workspace_id, deal_id: f.deal_id, kind: 'Edit', body, actor_id: mem.id, extra: { by: mem.name, field: 'next_check_date', old: (f.extra || {}).nextCheckDate || null, new: ncd || null } } as any);
      return Response.json({ ok: true, code, next_check_date: ncd || null });
    }
    const newDate = String(b.renewal_date || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(newDate)) return Response.json({ error: 'Pick a valid date (YYYY-MM-DD).' }, { status: 400 });
    const oldDate = f.renewal_date;
    const { error } = await (sb as any).from('fundings').update({ renewal_date: newDate, renewal_moved_at: null, updated_at: new Date().toISOString() }).eq('id', f.id);
    if (error) return Response.json({ error: error.message }, { status: 400 });
    await sb.from('activities').insert({ workspace_id: mem.workspace_id, deal_id: f.deal_id, kind: 'Edit', body: `Renewal date changed: ${oldDate || '—'} → ${newDate} (by ${mem.name})`, actor_id: mem.id, extra: { by: mem.name, field: 'renewal_date', old: oldDate, new: newDate } } as any);
    return Response.json({ ok: true, code, old_date: oldDate, new_date: newDate });
  } catch (e) { return Response.json({ error: (e as Error).message }, { status: 500 }); }
}
