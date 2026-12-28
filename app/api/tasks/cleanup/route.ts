/* eslint-disable @typescript-eslint/no-explicit-any */
import { createClient } from '@/lib/supabase/server';

const CLOSED = new Set(['FND', 'DEC', 'WDR', 'RNW']);

export async function POST() {
  try {
    const sb = await createClient();
    const { data: { user } } = await sb.auth.getUser();
    if (!user) return Response.json({ error: 'Please log in again.' }, { status: 401 });
    const { data: mem } = await sb.from('members').select('id, role, workspace_id').eq('user_id', user.id).eq('active', true).limit(1).single();
    if (!mem || mem.role !== 'owner') return Response.json({ error: 'Only owners can run cleanup.' }, { status: 403 });

    const ws = mem.workspace_id;
    const { data: deals } = await sb.from('deals').select('id, stage').eq('workspace_id', ws);
    if (!deals) return Response.json({ error: 'Could not read deals.' }, { status: 500 });
    const closedDealIds = deals.filter((d: any) => CLOSED.has(d.stage)).map((d: any) => d.id);
    if (!closedDealIds.length) return Response.json({ deleted: 0, message: 'No closed deals found.' });

    let deleted = 0;
    for (let i = 0; i < closedDealIds.length; i += 50) {
      const batch = closedDealIds.slice(i, i + 50);
      const { data } = await sb.from('tasks').delete().eq('workspace_id', ws).in('deal_id', batch).select('id');
      deleted += data?.length || 0;
    }
    return Response.json({ deleted, message: `Removed ${deleted} tasks from ${closedDealIds.length} closed deals.` });
  } catch (e: any) {
    return Response.json({ error: e.message || 'Server error' }, { status: 500 });
  }
}
