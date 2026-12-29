/* eslint-disable @typescript-eslint/no-explicit-any */
import { fail, HttpError, ownerContext } from '@/lib/google/server';
import { adminClient } from '@/lib/google/background';
import { syncFolders } from '@/lib/workflows/engine';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(req: Request) {
  try {
    const { ws, memberId } = await ownerContext();
    const db = adminClient() as any;
    if (!db) throw new HttpError(503, 'SUPABASE_SERVICE_ROLE_KEY is not set.');
    const body = await req.json().catch(() => ({}));
    const dealId = String(body.deal_id || '');
    if (!dealId) throw new HttpError(400, 'deal_id is required.');

    const deals = (await db.from('deals').select('id, code, business, contact_name, contact_email, contact_phone, stage').eq('workspace_id', ws).eq(UUID.test(dealId) ? 'id' : 'code', dealId).limit(1)).data as any[] || [];
    if (!deals.length) return Response.json({ enrolled: false, reason: 'Deal not found.' });
    const deal = deals[0];
    if (deal.stage !== 'DOC') return Response.json({ enrolled: false, reason: 'Deal is not in DOC stage.' });
    const email = String(deal.contact_email || '').trim().toLowerCase();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return Response.json({ enrolled: false, reason: 'No valid email on deal.' });

    const wf = ((await db.from('email_workflows').select('id').eq('workspace_id', ws).eq('folder', 'stage_docs').neq('status', 'deleted').limit(1)).data as any[] || [])[0];
    if (!wf) return Response.json({ enrolled: false, reason: 'No active bank statement workflow.' });

    const existing = ((await db.from('email_workflow_people').select('id, status').eq('workflow_id', wf.id).eq('email', email).limit(1)).data as any[] || [])[0];
    if (existing && ['active', 'paused'].includes(existing.status)) return Response.json({ enrolled: false, reason: 'Already enrolled.' });

    await syncFolders(db, ws, wf.id);

    const nmCheck = (await db.from('nurture_merchants').select('id').eq('workspace_id', ws).eq('sequence', 'stage_docs').eq('email', email).limit(1)).data as any[] || [];
    if (!nmCheck.length) {
      await db.from('nurture_merchants').insert({
        workspace_id: ws, sequence: 'stage_docs', email, business: deal.business || '',
        contact_name: deal.contact_name || '', phone: deal.contact_phone || '',
        deal_id: deal.id, status: 'active', emails_sent: 0,
      });
    }

    const r = await db.rpc('email_workflow_add', {
      p_ws: ws, p_workflow: wf.id,
      p_people: [{ email, name: deal.contact_name || '', business: deal.business || '', phone: deal.contact_phone || '', deal_id: deal.id }],
      p_actor: memberId,
    });
    if (r.error) throw new Error(r.error.message);
    return Response.json({ enrolled: true, deal: deal.code, email, added: r.data?.added || 0 });
  } catch (e) { return fail(e); }
}
