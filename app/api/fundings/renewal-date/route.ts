/* eslint-disable @typescript-eslint/no-explicit-any */
import { createClient } from '@/lib/supabase/server';

export async function POST(req: Request) {
  try {
    const sb = await createClient();
    const { data: { user } } = await sb.auth.getUser();
    if (!user) return Response.json({ error: 'Please log in again.' }, { status: 401 });
    const b = await req.json().catch(() => ({}));
    const code = String(b.code || '');
    const newDate = String(b.renewal_date || '');
    if (!code) return Response.json({ error: 'Which funding?' }, { status: 400 });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(newDate)) return Response.json({ error: 'Pick a valid date (YYYY-MM-DD).' }, { status: 400 });
    const { data: mem } = await sb.from('members').select('id, name, role, workspace_id').eq('user_id', user.id).eq('active', true).limit(1).single();
    if (!mem || mem.role !== 'owner') return Response.json({ error: 'Only an owner can change renewal dates.' }, { status: 403 });
    const { data: f } = await (sb as any).from('fundings').select('id, code, renewal_date, deal_id').eq('workspace_id', mem.workspace_id).eq('code', code).single();
    if (!f) return Response.json({ error: `Funding ${code} not found.` }, { status: 404 });
    const oldDate = f.renewal_date;
    const { error } = await (sb as any).from('fundings').update({ renewal_date: newDate, renewal_moved_at: null, updated_at: new Date().toISOString() }).eq('id', f.id);
    if (error) return Response.json({ error: error.message }, { status: 400 });
    await sb.from('activities').insert({ workspace_id: mem.workspace_id, deal_id: f.deal_id, kind: 'Edit', body: `Renewal date changed: ${oldDate || '—'} → ${newDate} (by ${mem.name})`, actor_id: mem.id, extra: { by: mem.name, field: 'renewal_date', old: oldDate, new: newDate } } as any);
    return Response.json({ ok: true, code, old_date: oldDate, new_date: newDate });
  } catch (e) { return Response.json({ error: (e as Error).message }, { status: 500 }); }
}
