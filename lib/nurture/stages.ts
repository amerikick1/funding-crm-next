import 'server-only';
/* eslint-disable @typescript-eslint/no-explicit-any */
import type { SupabaseClient } from '@supabase/supabase-js';
import { docStatus } from '@/lib/alerts/docCheck';
import { PHONE } from '@/lib/email/template';
import { optedOut } from './optout';

// Stage emails (user, 12/21): 5 email sequences that follow a deal's pipeline stage.
//  - Deals that qualify are added by themselves (every background run) and their emails are written from fixed
//    templates (no AI). NOTHING is sent until a person presses Approve on the Nurture page.
//  - One sequence per merchant: a deal moving to another stage stops the old stage's unsent emails; anyone already
//    running in another sequence is skipped (not stopped).
//  - Daily sequences send on weekdays only (New York time).
type Sb = SupabaseClient<any, any, any>;

export type StageSeq = { key: string; name: string; short: string; stages: string[]; steps: { step: number; day: number; purpose: string }[]; daily: boolean };
const daily = (purposes: string[]) => purposes.map((purpose, i) => ({ step: i + 1, day: i + 1, purpose }));
export const STAGE_SEQS: StageSeq[] = [
  { key: 'stage_docs', name: 'Missing Documents / New Packages', short: 'New Packages', stages: ['DOC'], daily: true, steps: daily([
    'Ask for the missing documents', 'Friendly reminder', 'Why we need them', 'Make it easy: reply with the PDFs', 'Offer help', 'Ask if anything is in the way', 'Last reminder']) },
  { key: 'stage_ona', name: 'Offer Not Accepted', short: 'Offer not accepted', stages: ['ONA'], daily: true, steps: daily([
    'Check in after the offer', 'Ask what would make it work', 'Other options we can look at', 'Offer a quick call', 'Timing: is later better?', 'Ask for any questions', 'Last note: the door stays open']) },
  { key: 'stage_review', name: 'Submitted / In Underwriting', short: 'Under review', stages: ['SUB', 'REV'], daily: false, steps: [
    { step: 1, day: 1, purpose: 'Your file is being reviewed (asks for the driver\'s license if we do not have it)' }] },
  { key: 'stage_accepted', name: 'Offer Accepted', short: 'Offer accepted', stages: ['ACC'], daily: false, steps: [
    { step: 1, day: 1, purpose: 'Congratulations: get ready for the agreement' }] },
  { key: 'stage_funded', name: 'Funded', short: 'Funded', stages: ['FND'], daily: false, steps: [
    { step: 1, day: 1, purpose: 'Congratulations on your funding' }, { step: 2, day: 7, purpose: 'One-week check-in' },
    { step: 3, day: 30, purpose: '30-day check-in' }, { step: 4, day: 60, purpose: '60-day check-in' }, { step: 5, day: 90, purpose: '90-day check-in: future needs' }] },
];
// Missed Payments: 5 emails over 3 days. Manual only — no auto-enrollment.
const MISSED_PAYMENTS_SEQ: StageSeq = { key: 'missed_payments', name: 'Missed Payments', short: 'Missed payment', stages: [], daily: false, steps: [
  { step: 1, day: 0, purpose: 'Missed payment alert' }, { step: 2, day: 1, purpose: 'Urgent: action required' },
  { step: 3, day: 2, purpose: 'Options to assist' }, { step: 4, day: 2, purpose: 'Final notice' },
  { step: 5, day: 3, purpose: 'Escalation pending' }] };
// No Application: 1 email. Manual only — no auto-enrollment.
const NO_APP_SEQ: StageSeq = { key: 'no_application', name: 'No Application', short: 'No app', stages: [], daily: false, steps: [
  { step: 1, day: 0, purpose: 'Pre-approved, finish your application' }] };
// MCA Declined Deals: 4 emails over 60 days. Auto-enrolls on stage DEC.
const DECLINED_SEQ: StageSeq = { key: 'declined', name: 'MCA Declined Deals', short: 'Declined', stages: ['DEC'], daily: false, steps: [
  { step: 1, day: 0, purpose: 'Declined: options to explore' }, { step: 2, day: 31, purpose: 'Ready to review again' },
  { step: 3, day: 45, purpose: 'Take your business to the next level' }, { step: 4, day: 60, purpose: 'It\'s been a while' }] };
// Referral: 1 email. Auto-enrolls on stage FND (after stage_funded runs).
const REFERRAL_SEQ: StageSeq = { key: 'referral', name: 'Referral', short: 'Referral', stages: ['FND'], daily: false, steps: [
  { step: 1, day: 95, purpose: 'Ask for referrals' }] };

export const STAGE_SEQS_ALL = [...STAGE_SEQS, DECLINED_SEQ, REFERRAL_SEQ, MISSED_PAYMENTS_SEQ, NO_APP_SEQ];
export const STAGE_KEYS = STAGE_SEQS_ALL.map((s) => s.key);
export const stageSeq = (key: string) => STAGE_SEQS_ALL.find((s) => s.key === key) || null;
export const isStageSeq = (key: string) => STAGE_KEYS.includes(key);

const RUNNING = new Set(['drafts_ready', 'active', 'replied', 'interested', 'negotiating', 'ready', 'follow_up', 'paused']);
const must = <T,>(r: { data: T; error: any }, what: string): T => { if (r.error) throw new Error(`${what}: ${r.error.message}`); return r.data; };
const mail = (s: string) => (String(s || '').toLowerCase().match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/) || [''])[0];
const digits = (s: string) => String(s || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
const money = (n: any) => (+n ? '$' + Math.round(+n).toLocaleString('en-US') : '');

/** The template emails for one merchant (fixed text, no AI). need = documents still missing. */
export function stageEmails(seqKey: string, m: any, need: string[]) {
  const biz = m.business || 'your business';
  const name = (m.contact_name || '').split(/\s/)[0] || '';
  const list = need.length ? need.map((x) => `- ${x}`).join('\n') : '';
  const T: Record<string, { subject: string; body: string }[]> = {
    stage_docs: [
      { subject: `Documents needed for ${biz}`, body: `Thanks for applying with us. To move your file forward we still need:\n\n${list}\n\nYou can reply to this email with the PDFs attached.` },
      { subject: `Quick reminder: documents for ${biz}`, body: `Just a reminder that we are still waiting on:\n\n${list}\n\nOnce we have them we can send your file to our lenders.` },
      { subject: 'Why we need these documents', body: `Lenders look at your most recent bank statements and a signed application to decide on an offer. Without them we cannot get you options.\n\nStill needed:\n${list}` },
      { subject: 'Just reply with the PDFs', body: `The easiest way: reply to this email and attach the files. Phone photos or screenshots of the statements are fine too.\n\nStill needed:\n${list}` },
      { subject: 'Can I help with the documents?', body: `If you are not sure how to download your statements, or which ones we need, just reply and I will walk you through it.\n\nStill needed:\n${list}` },
      { subject: 'Anything in the way?', body: `I have not seen the documents yet. Is anything holding you up? If the timing is not right, just let me know.\n\nStill needed:\n${list}` },
      { subject: `Last reminder: ${biz}`, body: `This is my last reminder about your file. When you are ready, reply with:\n\n${list}\n\nand we will pick it up right away.` },
    ],
    stage_ona: [
      { subject: 'Following up on your offer', body: `I saw the offer did not work out for you this time. Thanks for considering it.\n\nIf you tell me what did not fit (amount, payment, term), I can look for something better.` },
      { subject: 'What would make it work?', body: 'Was it the amount, the daily or weekly payment, or the length of the term? A one-line reply helps me find the right option.' },
      { subject: 'Other options for you', body: 'We work with many lenders, so there may be a better fit: a different amount, a longer term or a lower payment. Want me to check?' },
      { subject: 'Quick call?', body: 'Happy to go over your options on a quick call. Reply with a good time and the best number to reach you.' },
      { subject: 'Is later better?', body: 'If now is not the right time, no problem. Tell me when to check back and I will reach out then.' },
      { subject: 'Any questions?', body: 'If anything about the offer or the process was unclear, just reply. I am happy to explain.' },
      { subject: 'The door stays open', body: 'This is my last note for now. Whenever you need working capital, just reply to this email and we will pick it up.' },
    ],
    stage_review: [
      { subject: `Your file is being reviewed: ${biz}`, body: `Good news: your file has been submitted and is now being reviewed by our lenders. We will let you know as soon as we hear back.${need.length ? `\n\nTo prepare your contract quickly, please send:\n${list}` : ''}` },
    ],
    stage_accepted: [
      { subject: `Congratulations, ${biz}!`, body: `Congratulations on accepting your offer${m.lender ? ` with ${m.lender}` : ''}${money(m.offer_amount) ? ` for ${money(m.offer_amount)}` : ''}!\n\nThe next step is the agreement. We are preparing your contract now. Please keep an eye on your email for it, and have your business bank login ready in case the lender asks to verify.${need.length ? `\n\nPlease send us:\n${list}` : ''}` },
    ],
    stage_funded: [
      { subject: `Congratulations on your funding, ${biz}!`, body: `Congratulations: your funding${money(m.offer_amount) ? ` of ${money(m.offer_amount)}` : ''} is complete! Thank you for working with Allstate Fund Pros.\n\nIf you have any questions about your payments, just reply to this email.` },
      { subject: 'How is everything going?', body: 'Just checking in a week after your funding. Did everything arrive as expected? Let me know if you need anything.' },
      { subject: '30-day check-in', body: 'It has been about a month since your funding. How is the business doing? If anything comes up, I am here to help.' },
      { subject: '60-day check-in', body: 'A quick check-in at two months. If you are planning for growth, inventory or a slow season, keep us in mind.' },
      { subject: 'Planning ahead', body: 'It has been about three months since your funding. As you pay it down you may qualify for more. Reply anytime and we can check your options.' },
    ],
    missed_payments: [
      { subject: 'Important: Missed Payment Alert', body: `Dear ${name},\n\nWe hope everything is okay. We wanted to remind you that your recent loan payment is currently outstanding. Kindly review your payment schedule and ensure that the necessary arrangements are made.\n\nWe understand that unexpected situations can arise, and we are here to help find a solution that works for you. If you are facing difficulties or need assistance, please don't hesitate to reach out.\n\nPlease disregard this mail if you have already made the payment.` },
      { subject: 'Urgent: Action Required for Missed Payment', body: `Hey ${name},\n\nThis is a follow-up regarding the unsuccessful payment of your borrowed capital. The account is now overdue. Continued failure to address this matter may result in additional charges or consequences.\n\nPlease respond, as we DO NOT want to head in that direction.\n\nWe urge you to take immediate action. If you are experiencing difficulties, please contact our team to discuss possible solutions.\n\nPlease disregard this mail if you have already made the payment.` },
      { subject: 'IMPORTANT: Options to Assist with Your Loan Payment', body: `Hi ${name},\n\nIt's come to our attention that your loan payment is still outstanding. We understand that unexpected circumstances can arise.\n\nIs it a bad time financially? We're willing to help you by offering financial assistance.\n\nWe can lower payments or figure out a way to get you back on track. But, if you keep ignoring us, we won't be able to assist you.\n\nTo help you navigate this, we would like to discuss it over a phone call.\n\nPlease contact ${PHONE} to discuss the options available to you.\n\nKindly disregard this email if the payment has been made.` },
      { subject: 'Final Notice: Urgent Action Required', body: `Hey ${name},\n\nThis is a final notice regarding your overdue loan payment. Despite our previous reminders, we have yet to receive your payment. This is the final notice before we escalate the matter further, which may impact your account.\n\nUrgently address this issue by contacting our support team. We are here to help find a resolution that suits your circumstances. We are here to assist you, but prompt action is crucial.\n\nImmediate payment will result in our closing this issue without the need for legal action.\n\nKindly disregard this email if the payment has been made.` },
      { subject: 'Final Notice: Escalation Pending for Unresolved Payment', body: `Hello ${name},\n\nThis is your final notice regarding the unpaid invoice that was due. We have made several attempts to contact you but have not received any response.\n\nAs a result, we are preparing to send your file to collections, and you will be held liable for the unpaid balance and attorney expenses as per the contract.\n\nWe understand that situations can arise where payments can be delayed.\n\nTherefore, if you would like to resolve the issue without going into a legal battle, please get in touch with us. We are willing to work with you and help you lower the payment.\n\nPlease respond to this message as soon as possible so that we can help you out with the situation.` },
    ],
    no_application: [
      { subject: `Your business has been Pre-Approved for Up to $70,000 in Funding!`, body: `Hi ${name},\n\nCongratulations! We've received your inquiry for business funding, and based on the information provided, you've been pre-approved for up to $70,000 in business funding.\n\nProduct Features:\n- No Prepayment Penalties\n- Flexible Rates and Terms\n- Does not impact your credit\n\nTo complete the approval process, please click the link below to finish your application and upload your business bank statements from the past 4 months directly to our portal. Alternatively, you may reply to this email with the required documents attached.\n\nApplication: https://allstatefundpros.com/step-2/\n\nApplying is free, it won't affect your credit score, and we can provide funding for your business within 24 hours of receiving your application!\n\nPlease feel free to reach out if you have any questions. We're here to help!` },
    ],
    declined: [
      { subject: `Important Update: Your Loan Application Status`, body: `Hello ${name},\n\nWe hope you're doing well. We wanted to update you on your recent business funding application. After careful review, we're unable to approve it at this time, as it did not meet our current lending criteria.\n\nWe understand this may not be the news you were hoping for, but we don't want this to be the end of your funding journey. There are still several ways we can work together to help you get approved in the near future:\n\n1. Credit Repair Assistance - If credit score is a factor, we can connect you with trusted credit repair services to help improve your eligibility for future funding.\n2. Property Refinancing - If you own real estate, we may be able to explore refinancing options to free up capital for your business.\n3. Reapplication Next Month - You're welcome to reapply with updated bank statements. Sometimes, just one month's difference in financials can open the door to approval.\n\nOur goal is to help you find the best path forward. If you'd like to discuss any of these options or explore other funding solutions, feel free to reply to this email.\n\nThank you for considering Allstate Fund Pros. We're committed to supporting your business growth and success.` },
      { subject: `We'd Love to Review Your File Again!`, body: `Hello ${name},\n\nIt's been over 30 days since we last reviewed your file. We wanted to let you know that we're ready to review your file again and help fund your business. Please let us know if you're still interested in working with us. Thank you!` },
      { subject: `Let's Take Your Business to the Next Level!`, body: `Hi ${name},\n\nIt's been over 45 days since we last reviewed your file. We wanted to reach out and let you know that we are ready to take another look and potentially fund your business. If you're still interested, please let us know, and we can start the process.\n\nYou can start here: https://allstatefundpros.com/step-2/` },
      { subject: `It's been a while!`, body: `Hi ${name},\n\nIt's been over 60 days since we last reviewed your file for funding. We're reaching out to let you know that we're ready to review your file again and provide you with the best funding options available. Please let us know if you're still interested in moving forward with your funding needs.\n\nClick here: https://allstatefundpros.com/step-2/` },
    ],
    referral: [
      { subject: 'Referral Program - Allstate Fund Pros', body: `Hi ${name},\n\nThank you for continuing to trust Allstate Fund Pros. It's a pleasure to serve you! You're one of our best business partners, and we're grateful for your loyalty.\n\nI was wondering if you might know any business owners who are also looking for additional capital and who would want their business to grow. If so, I wanted to personally invite you to share our brand with them via our referral program.\n\nWhenever you refer a friend through our program, and they were successfully funded, we'll give you a gift certificate to thank you for helping our business grow.\n\nThanks in advance,\nAllstate Fund Pros\nwww.AllstateFundPros.com` },
    ],
  };
  const sq = stageSeq(seqKey)!;
  return (T[seqKey] || []).map((e, i) => ({ step: i + 1, subject: e.subject.slice(0, 200), body: e.body }))
    .filter((e) => sq.steps.some((s) => s.step === e.step));
}

/** Documents this merchant still needs to send, for the email text and the "What I need" box. */
async function needFor(sb: Sb, seqKey: string, dealId: string) {
  if (seqKey === 'stage_docs') { try { return (await docStatus(sb, dealId)).missing; } catch { return []; } }
  if (seqKey === 'stage_review' || seqKey === 'stage_accepted') {
    const { data } = await sb.from('documents').select('id').eq('deal_id', dealId).eq('doc_key', 'dl').eq('received', true).limit(1);
    return data && (data as any[]).length ? [] : ["driver's license (photo of the front)"];
  }
  return [];
}

const stopRows = async (sb: Sb, ids: string[], why: string) => {
  if (!ids.length) return;
  await sb.from('nurture_merchants').update({ status: 'completed', next_action: why, next_send_at: null }).in('id', ids);
};

/** Adds every deal that qualifies for a stage sequence and writes its emails (drafts). Sends nothing. */
export async function enrollStages(sb: Sb, ws: string, { dryRun = false } = {}) {
  const allStages = STAGE_SEQS_ALL.flatMap((s) => s.stages).filter(Boolean);
  const deals = must(await sb.from('deals').select('id, code, business, contact_name, contact_email, contact_phone, stage, amount, owner_id, agent_name')
    .eq('workspace_id', ws).in('stage', allStages).limit(5000), 'deals') as any[];
  const ms = must(await sb.from('nurture_merchants').select('id, source_key, email, sequence, status, deal_id').eq('workspace_id', ws).limit(10000), 'nurture') as any[];
  const dnc = new Set((must(await sb.from('do_not_call').select('phone').eq('workspace_id', ws), 'dnc') as any[]).map((x) => digits(x.phone)));
  const funds = must(await sb.from('fundings').select('deal_id, amount, funded_at, lenders(name)').eq('workspace_id', ws).order('funded_at', { ascending: false }).limit(10000), 'fundings') as any[];
  const keys = new Set(ms.map((m) => m.source_key)), gone = await optedOut(sb, ws);
  const out = { added: 0, stopped: 0, skipped: [] as { code: string; seq: string; why: string }[], list: [] as { code: string; business: string; seq: string }[] };

  // 1. a deal that left the stage: its unsent stage emails stop (sent ones stay as history)
  const stageOf = new Map(deals.map((d) => [d.id, d.stage]));
  const moved = ms.filter((m) => isStageSeq(m.sequence) && RUNNING.has(m.status) && m.deal_id && !stageSeq(m.sequence)!.stages.includes(stageOf.get(m.deal_id) || ''));
  if (!dryRun && moved.length) { await stopRows(sb, moved.map((m) => m.id), 'Deal moved to another stage'); out.stopped += moved.length; }

  const seen = new Set<string>();
  for (const d of deals) {
    const seqs = STAGE_SEQS_ALL.filter((s) => s.stages.includes(d.stage));
    for (const sq of seqs) {
    const email = mail(d.contact_email);
    const key = `${sq.key}:${d.id}`; // once per deal per sequence: a deal is never added to the same sequence twice
    if (keys.has(key)) continue;
    const skip = (why: string) => out.skipped.push({ code: d.code, seq: sq.name, why });
    if (!email) { skip('No email address on the deal'); continue; }
    if (d.contact_phone && dnc.has(digits(d.contact_phone))) { skip('On Do Not Call'); continue; }
    if (gone.has(email)) { skip('Opted out of emails'); continue; }
    if (seen.has(`${sq.key}:${email}`)) { skip('Same email as another deal on this list'); continue; }
    const f = funds.find((x) => x.deal_id === d.id);
    if (sq.key === 'stage_funded') {
      if (!f) { skip('No funding recorded'); continue; }
      if (Date.now() - Date.parse(f.funded_at) > 90 * 864e5) { skip('Funded more than 90 days ago'); continue; }
    }
    if (sq.key === 'referral') {
      if (!f) { skip('No funding recorded'); continue; }
    }
    // one sequence per person: someone already running in another sequence is left there (never stopped from here;
    // the offer, statements and renewal sequences stop themselves when the deal changes stage)
    const other = ms.find((m) => RUNNING.has(m.status) && !(isStageSeq(m.sequence) && moved.some((x) => x.id === m.id)) && (String(m.email).toLowerCase() === email || (m.deal_id && m.deal_id === d.id)));
    if (other) { skip(`Already in the ${other.sequence} sequence (${other.status})`); continue; }
    seen.add(`${sq.key}:${email}`);
    out.list.push({ code: d.code, business: d.business, seq: sq.name });
    if (dryRun) continue;
    const need = await needFor(sb, sq.key, d.id);
    const now = new Date();
    const firstSend = stageSchedule(sq.key, now)[0];
    const row = { workspace_id: ws, source_key: key, sequence: sq.key, segment: sq.name, deal_id: d.id, business: String(d.business || '').slice(0, 200),
      contact_name: d.contact_name || '', email, phone: d.contact_phone || '', lender: sq.key === 'stage_funded' ? f?.lenders?.name || '' : '',
      offer_amount: sq.key === 'stage_funded' ? +f?.amount || null : +d.amount || null, offer_date: f ? String(f.funded_at).slice(0, 10) : null,
      status: 'active', started_at: now.toISOString(), next_send_at: firstSend?.toISOString() ?? null, next_action: 'Sequence running: wait for a reply',
      extra: { stageAtStart: d.stage, need, agent: d.agent_name || '', from: `Deal ${d.code} in ${sq.name}` } };
    const ins = await sb.from('nurture_merchants').upsert(row, { onConflict: 'workspace_id,source_key', ignoreDuplicates: true }).select('id');
    if (ins.error) throw new Error(`stage add: ${ins.error.message}`);
    const id = (ins.data as any[])?.[0]?.id;
    if (!id) continue;
    // Offer Accepted starts the contract process: a task for the deal owner (once per deal)
    if (sq.key === 'stage_accepted') {
      await sb.from('tasks').upsert({ workspace_id: ws, code: `contract:${d.id}`, title: `Prepare the contract (${d.business})`.slice(0, 300), deal_id: d.id,
        due_date: new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date()), owner_id: d.owner_id, created_by_workflow: 'stage_accepted', extra: { deal: d.code } },
      { onConflict: 'workspace_id,code', ignoreDuplicates: true });
    }
    out.added++;
  } // end for sq
  } // end for d
  return out;
}

/** Before each stage email: stop if the deal left the stage, the documents arrived, or they are on Do Not Call. */
export async function stageStop(sb: Sb, ws: string, m: any): Promise<string | null> {
  if (m.phone) {
    const { data: dn } = await sb.from('do_not_call').select('phone').eq('workspace_id', ws).eq('phone', digits(m.phone)).maybeSingle();
    if (dn) return 'On Do Not Call';
  }
  const sq = stageSeq(m.sequence);
  if (!sq || !m.deal_id) return null;
  if (!sq.stages.length) return null; // manual-only sequences (missed_payments, no_application) don't auto-stop
  const { data: d } = await sb.from('deals').select('stage').eq('id', m.deal_id).maybeSingle();
  if (d && !sq.stages.includes((d as any).stage)) return `Deal moved to ${(d as any).stage}: sequence done`;
  if (sq.key === 'stage_docs') { try { if ((await docStatus(sb, m.deal_id)).complete) return 'Documents received: sequence done'; } catch { /* keep going */ } }
  return null;
}

/** Send dates: daily sequences = one email per weekday; others = day offsets, moved off weekends. */
export function stageSchedule(seqKey: string, start: Date) {
  const sq = stageSeq(seqKey)!;
  const DAY = 864e5;
  const wk = (t: number) => ['Sat', 'Sun'].includes(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short' }).format(new Date(t)));
  const out: Date[] = [];
  let t = +start;
  while (wk(t)) t += DAY;
  for (const s of sq.steps) {
    if (sq.daily) { if (out.length) { t += DAY; while (wk(t)) t += DAY; } out.push(new Date(t)); }
    else { let x = +start + Math.max(0, s.day - 1) * DAY; while (wk(x)) x += DAY; out.push(new Date(x)); }
  }
  return out;
}
