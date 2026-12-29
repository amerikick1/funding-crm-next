/* eslint-disable @typescript-eslint/no-explicit-any */
import { adminClient } from '@/lib/google/background';

// The website survey (allstatefundpros.com/survey) posts its answers to Zapier; a Zapier
// "Webhooks by Zapier → POST" step forwards them here. Each submission becomes a Lead with
// source "Website form" and every survey answer in the notes. Same email or phone within
// 30 days → the answers are added to that lead instead of creating a duplicate.
// The secret stays in Zapier (the website's JavaScript is public, so it never holds the secret).

const pick = (o: Record<string, string>, ...keys: string[]) => {
  for (const k of keys) { const v = o[k] ?? o[k.toLowerCase()]; if (v && String(v).trim()) return String(v).trim(); }
  return '';
};
const digits = (s: string) => s.replace(/\D/g, '');
const firstAmount = (s: string) => { const m = s.replace(/,/g, '').match(/\$?(\d+)/); return m ? Number(m[1]) : 0; };

export async function POST(req: Request) {
  const want = process.env.WEBSITE_LEAD_SECRET;
  const got = req.headers.get('x-afp-secret') || new URL(req.url).searchParams.get('secret') || '';
  if (!want || got !== want) return new Response('not allowed', { status: 403 });
  const sb = adminClient();
  if (!sb) return new Response('not set up', { status: 503 });

  let body: Record<string, string> = {};
  try {
    const type = req.headers.get('content-type') || '';
    if (type.includes('json')) body = await req.json();
    else { const f = await req.formData(); f.forEach((v, k) => { body[k] = String(v); }); }
  } catch { return new Response('bad body', { status: 400 }); }

  const first = pick(body, 'Name (First)', 'first', 'first_name');
  const last = pick(body, 'Name (Last)', 'last', 'last_name');
  const name = `${first} ${last}`.trim();
  const email = pick(body, 'Email', 'email').toLowerCase();
  const phone = pick(body, 'Cell Phone', 'phone', 'cell');
  if (!name || (!email && digits(phone).length < 7)) return new Response('missing name or contact', { status: 400 });

  const capital = pick(body, 'How Much Capital Do You Need?', 'capital');
  const purpose = pick(body, 'What Do You Need The Financing For?', 'purpose');
  const business = pick(body, 'Business Name', 'business', 'company') || `${name} (website survey)`;
  const skip = new Set(['Name (First)', 'Name (Last)', 'Email', 'Cell Phone', 'first', 'last', 'email', 'phone', 'secret']);
  const answers = Object.entries(body).filter(([k, v]) => !skip.has(k) && String(v).trim()).map(([k, v]) => `• ${k}: ${v}`).join('\n');
  const stamp = new Date().toLocaleString('en-US', { timeZone: 'America/New_York' });
  const note = `Website survey ${stamp} ET\n${answers}`;

  const { data: ws } = await sb.from('workspaces').select('id').order('created_at').limit(1).single();
  if (!ws) return new Response('no workspace', { status: 503 });

  // Same person again within 30 days: add the answers to the existing lead.
  const since = new Date(Date.now() - 30 * 86400e3).toISOString();
  const { data: recent } = await sb.from('leads').select('id, code, notes, email, phone').eq('workspace_id', ws.id).gte('created_at', since).limit(1000);
  const ph = digits(phone).slice(-10);
  const dup = (recent || []).find((l: any) => (email && l.email?.toLowerCase() === email) || (ph.length === 10 && digits(l.phone || '').slice(-10) === ph));
  if (dup) {
    await sb.from('leads').update({ notes: `${dup.notes ? dup.notes + '\n\n' : ''}${note}`, updated_at: new Date().toISOString() }).eq('id', dup.id);
    return Response.json({ ok: true, lead: dup.code, updated: true });
  }

  for (let attempt = 0; attempt < 5; attempt++) {
    const { data: codes } = await sb.from('leads').select('code').eq('workspace_id', ws.id).like('code', 'L-%').order('created_at', { ascending: false }).limit(2000);
    const max = Math.max(2000, ...(codes || []).map((r: any) => Number(String(r.code).split('-')[1]) || 0));
    const code = `L-${max + 1 + attempt}`;
    const { error } = await sb.from('leads').insert({
      workspace_id: ws.id, code, name, business, phone, email, source: 'Website form', status: 'New',
      amount: firstAmount(capital), use_of_funds: purpose, notes: note,
    });
    if (!error) return Response.json({ ok: true, lead: code });
    if (!/duplicate|unique/i.test(error.message)) return new Response(`save failed: ${error.message}`, { status: 500 });
  }
  return new Response('could not get a lead number', { status: 500 });
}
