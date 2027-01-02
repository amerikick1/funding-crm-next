/* eslint-disable @typescript-eslint/no-explicit-any */
import { adminClient } from '@/lib/google/background';
import { workspaceToken } from '@/lib/google/server';
import { sendSlack } from '@/lib/alerts/slack';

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

// The survey page posts here directly from the visitor's browser. Those posts carry no secret
// (page code is public), so they are only accepted from our own website, must leave the hidden
// trap field empty, and are limited per visitor. Zapier or other servers use the secret instead.
const WEB_LEADS_SHEET = '1jzk73ctxed3mTvO2Xa9GLwaYB6GBHL12lxVoaMYD1ik'; // Allstate Leads — Web & Facebook
const SITES = ['https://allstatefundpros.com', 'https://www.allstatefundpros.com'];
const recentHits = new Map<string, number[]>();
const cors = (origin: string) => (SITES.includes(origin) ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', Vary: 'Origin' } : {}) as Record<string, string>;

export async function OPTIONS(req: Request) {
  return new Response(null, { status: 204, headers: cors(req.headers.get('origin') || '') });
}

export async function POST(req: Request) {
  const origin = req.headers.get('origin') || '';
  const h = cors(origin);
  const reply = (body: string | object, status = 200) => typeof body === 'string' ? new Response(body, { status, headers: h }) : Response.json(body, { status, headers: h });
  const want = process.env.WEBSITE_LEAD_SECRET;
  const got = req.headers.get('x-afp-secret') || new URL(req.url).searchParams.get('secret') || '';
  const fromSite = SITES.includes(origin);
  if (!(want && got === want) && !fromSite) return reply('not allowed', 403);
  if (fromSite && !(want && got === want)) {
    const ip = (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() || 'unknown';
    const now = Date.now(), list = (recentHits.get(ip) || []).filter((t) => now - t < 3600e3);
    if (list.length >= 5) return reply('too many', 429);
    list.push(now); recentHits.set(ip, list);
  }
  const sb = adminClient();
  if (!sb) return reply('not set up', 503);

  let body: Record<string, string> = {};
  try {
    const type = req.headers.get('content-type') || '';
    if (type.includes('json')) body = await req.json();
    else { const f = await req.formData(); f.forEach((v, k) => { body[k] = String(v); }); }
  } catch { return reply('bad body', 400); }
  if (pick(body, 'website', 'company_url')) return reply({ ok: true }); // hidden trap field filled in: a bot

  const first = pick(body, 'Name (First)', 'first', 'first_name');
  const last = pick(body, 'Name (Last)', 'last', 'last_name');
  const name = `${first} ${last}`.trim();
  const email = pick(body, 'Email', 'email').toLowerCase();
  const phone = pick(body, 'Cell Phone', 'phone', 'cell');
  if (!name || (!email && digits(phone).length < 7)) return reply('missing name or contact', 400);

  const capital = pick(body, 'How Much Capital Do You Need?', 'capital');
  const purpose = pick(body, 'What Do You Need The Financing For?', 'purpose');
  const business = pick(body, 'Business Name', 'business', 'company') || `${name} (website survey)`;
  const source = pick(body, 'source') || 'Website form';
  const companyType = pick(body, 'Please, Select Your Company Type', 'What type of company do you have?', 'company_type');
  const checking = pick(body, 'Do You Currently Have A Business Checking Account?', 'Do you have a business checking account?', 'has_checking');
  const tib = pick(body, 'How Long Have You Been In Business?', 'How long has your business been operating?', 'tib', 'time_in_business');
  const revenue = pick(body, 'How Much Revenue Was Deposited Into Your Business Account Last Month?', 'What is your average monthly revenue?', 'monthly_revenue', 'revenue');
  const creditScore = pick(body, 'What Is Your Approximate Credit Score?', 'What is your personal credit score?', 'credit_score', 'fico');
  const extra: Record<string, string | boolean> = {};
  if (checking) extra.has_checking = /yes/i.test(checking);
  if (tib) extra.tib = tib;
  if (revenue) extra.monthly_revenue = revenue;
  if (creditScore) extra.credit_score = creditScore;
  const skip = new Set(['Name (First)', 'Name (Last)', 'Email', 'Cell Phone', 'first', 'last', 'email', 'phone', 'secret', 'website', 'company_url', 'source']);
  const answers = Object.entries(body).filter(([k, v]) => !skip.has(k) && String(v).trim()).map(([k, v]) => `• ${k}: ${v}`).join('\n');
  const stamp = new Date().toLocaleString('en-US', { timeZone: 'America/New_York' });
  const note = `${source === 'FB Leads' ? 'FB Lead' : 'Website survey'} ${stamp} ET\n${answers}`;

  const { data: ws } = await sb.from('workspaces').select('id').order('created_at').limit(1).single();
  if (!ws) return reply('no workspace', 503);
  // Website survey (not FB): also add a row to the "Web Leads" tab of the "Allstate Leads — Web & Facebook" sheet, like Zapier
  // did before 12/29, and post an alert to Slack: #meta-leads if connected, else #funding-doctors (Alex, 1/2/27). A Google or Slack problem never stops the lead.
  const notify = async (code: string, again: boolean) => {
    if (source === 'FB Leads') return;
    try {
      const { token } = await workspaceToken(sb, ws.id);
      const ts = new Date().toLocaleString('sv-SE', { timeZone: 'America/New_York' }); // New York time, e.g. 2027-01-02 01:34:58 (Alex, 1/2/27)
      const row = [ts, first, last, phone, email, companyType, checking, tib, revenue, capital, purpose, creditScore];
      const r = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${WEB_LEADS_SHEET}/values/${encodeURIComponent("'Web Leads'!A:L")}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
        { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ values: [row] }), signal: AbortSignal.timeout(10_000) });
      if (!r.ok) console.error('website-lead sheet append', r.status, (await r.text()).slice(0, 300));
    } catch (e) { console.error('website-lead sheet append', (e as Error).message); }
    const text = [`:globe_with_meridians: *${again ? 'Website survey again' : 'New website lead'}* ${code}: ${name}`,
      [phone, email].filter(Boolean).join(' · '),
      [capital && `Needs ${capital}`, revenue && `Revenue ${revenue}`, tib && `In business ${tib}`, creditScore && `Credit ${creditScore}`, purpose].filter(Boolean).join(' · ')].filter(Boolean).join('\n');
    // #meta-leads when its link is saved in Settings → Slack, otherwise #funding-doctors as before (Alex, 1/2/27)
    if (!(await sendSlack(sb, ws.id, text, 'slack_leads').catch(() => false))) await sendSlack(sb, ws.id, text).catch(() => false);
  };

  // Same person again within 30 days: add the answers to the existing lead.
  const since = new Date(Date.now() - 30 * 86400e3).toISOString();
  const { data: recent } = await sb.from('leads').select('id, code, notes, email, phone').eq('workspace_id', ws.id).gte('created_at', since).limit(1000);
  const ph = digits(phone).slice(-10);
  const dup = (recent || []).find((l: any) => (email && l.email?.toLowerCase() === email) || (ph.length === 10 && digits(l.phone || '').slice(-10) === ph));
  if (dup) {
    await sb.from('leads').update({ notes: `${dup.notes ? dup.notes + '\n\n' : ''}${note}`, updated_at: new Date().toISOString() }).eq('id', dup.id);
    await notify(dup.code, true);
    return reply({ ok: true, lead: dup.code, updated: true });
  }

  for (let attempt = 0; attempt < 5; attempt++) {
    const { data: codes } = await sb.from('leads').select('code').eq('workspace_id', ws.id).like('code', 'L-%').order('created_at', { ascending: false }).limit(2000);
    const max = Math.max(2000, ...(codes || []).map((r: any) => Number(String(r.code).split('-')[1]) || 0));
    const code = `L-${max + 1 + attempt}`;
    const { error } = await sb.from('leads').insert({
      workspace_id: ws.id, code, name, business, phone, email, source, status: 'New',
      amount: firstAmount(capital), use_of_funds: purpose, notes: note,
      ...(companyType ? { industry: companyType } : {}),
      ...(Object.keys(extra).length ? { extra } : {}),
    });
    if (!error) { await notify(code, false); return reply({ ok: true, lead: code }); }
    if (!/duplicate|unique/i.test(error.message)) return reply(`save failed: ${error.message}`, 500);
  }
  return reply('could not get a lead number', 500);
}
