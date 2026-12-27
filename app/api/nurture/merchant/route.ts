/* eslint-disable @typescript-eslint/no-explicit-any */
import { fail, HttpError, ownerContext } from '@/lib/google/server';
import { stepsOf } from '@/lib/nurture/engine';

// GET ?id=: one merchant with its conversation history (from nurture_events) and sequence progress.
export async function GET(req: Request) {
  try {
    const { sb: typed, ws } = await ownerContext();
    const sb = typed as any;
    const id = new URL(req.url).searchParams.get('id') || '';
    const { data: m, error } = await sb.from('nurture_merchants').select('*').eq('workspace_id', ws).eq('id', id).maybeSingle();
    if (error || !m) throw new HttpError(404, 'Merchant not found.');
    const [events, deal] = await Promise.all([
      sb.from('nurture_events').select('*').eq('merchant_id', id).order('occurred_at'),
      (m as any).deal_id ? sb.from('deals').select('code, business, stage').eq('id', (m as any).deal_id).maybeSingle() : Promise.resolve({ data: null }),
    ]);
    const totalSteps = stepsOf(m).length;
    return Response.json({ merchant: { ...m, total_steps: totalSteps }, deal: deal.data, emails: [], events: events.data || [] });
  } catch (e) { return fail(e); }
}
