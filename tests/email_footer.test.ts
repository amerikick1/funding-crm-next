// How nurture emails end: postal address and "Reply stop", once. Lender outreach texts. One phone number everywhere.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WS, database, inSequence, inWorkflow, settings, withGmail, type Rows, type Sent } from './fake_crm.ts';
const { PHONE, exactEmail, merchantEmail, renderHtml, renderText, submissionEmail } = await import('../lib/email/template.ts');
const { sendDue, stepsOf } = await import('../lib/nurture/engine.ts');
const { STAGE_KEYS } = await import('../lib/nurture/stages.ts');
const { runWorkflows, workflowEmail } = await import('../lib/workflows/engine.ts');
const { checkAndAlert } = await import('../lib/alerts/docCheck.ts');

const ADDRESS = 'Allstate Fund Pros, 8007 189th Street, Hollis, NY 11423', STOP = 'Don\'t want these emails? Reply "stop" and we won\'t email you again.';
const SEQUENCES = ['offer', 'statements', 'renewal', 'lender_outreach', ...STAGE_KEYS];
const times = (s: string, x: string) => s.split(x).length - 1;
const seen = (html: string) => html.replace(/<br>/g, '\n').replace(/<[^>]+>/g, '').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
/** Every phone number in a text. */
const numbers = (s: string) => [...new Set(s.match(/\(?\b\d{3}\)?[ .-]?\d{3}[ .-]?\d{4}\b/g) || [])];

/** Sends one step of a sequence with the real sender. */
async function send(sequence: string, step: number, set: any = {}): Promise<Sent> {
  let out: Sent[] = [];
  const rows: Rows = { nurture_settings: [settings(set)], nurture_merchants: [inSequence('m1', 'sam@shop.test', { sequence, emails_sent: step - 1, lender: 'Kick', started_at: new Date().toISOString(), last_contact_at: null, phone: '' })] };
  const real = Date.now; Date.now = () => Date.parse('2027-01-04T15:00:00Z'); // a Monday
  rows.nurture_merchants[0].next_send_at = '2027-01-01T00:00:00.000Z'; rows.nurture_merchants[0].started_at = '2027-01-04T14:30:00.000Z';
  try { await withGmail([], async (sent) => { const r = await sendDue(database(rows), WS, 't', 'info@test'); assert.deepEqual(r.errors, []); out = sent; }); } finally { Date.now = real; }
  assert.equal(out.length, 1, `${sequence} step ${step}`);
  return out[0];
}

test('every email of every sequence ends with the address and how to stop, once, in both versions', async () => {
  for (const sq of SEQUENCES) for (const s of stepsOf({ sequence: sq })) {
    const m = await send(sq, s.step), name = `${sq} ${s.step}`;
    assert.ok(m.text.endsWith(`\n\n${ADDRESS}\n${STOP}`), name);
    assert.ok(seen(m.html).trim().endsWith(`${ADDRESS}\n${STOP}`), name);
    for (const x of [ADDRESS, STOP]) { assert.equal(times(m.text, x), 1, name); assert.equal(times(seen(m.html), x), 1, name); }
  }
});

const addresses: [string, any, string][] = [
  ['nothing saved', undefined, ADDRESS], ['empty', { 'Business address': '  ' }, ADDRESS], ['only the company name', { 'Business address': ' Allstate  Fund Pros ' }, ADDRESS],
  ['company name in capitals with a dot', { 'Business address': 'ALLSTATE FUND PROS.' }, ADDRESS],
  ['another address', { 'Business address': 'Allstate Fund Pros, 1 Main St, Queens, NY 11000' }, 'Allstate Fund Pros, 1 Main St, Queens, NY 11000'],
  ['an address without the company name', { 'Business address': '1 Main St, Queens, NY 11000' }, 'Allstate Fund Pros, 1 Main St, Queens, NY 11000']];
for (const [name, fill, line] of addresses) test(`address saved in settings: ${name}`, async () => {
  for (const sq of ['offer', 'lender_outreach']) { const m = await send(sq, 1, { fill }); assert.ok(m.text.endsWith(`\n\n${line}\n${STOP}`)); assert.ok(seen(m.html).includes(`${line}\n${STOP}`)); }
});

test('a text that already has the footer does not show it twice', () => {
  const e = merchantEmail('offer', 'Sam', 'S', `Hi Sam,\n\nHello.\n\n${ADDRESS}\n${STOP}`);
  for (const t of [renderText(e), seen(renderHtml(e))]) { assert.equal(times(t, ADDRESS), 1); assert.equal(times(t, STOP), 1); assert.match(t, /Hello\./); }
});

test('lender submissions and Email Workflow emails do not get this footer', () => {
  const sub = submissionEmail({ business: 'Shop', amount: 20000, extra: {} }, { name: 'Kick', contact: 'Al' }, []).spec;
  assert.ok(renderText(sub).endsWith('Submitted by Allstate Fund Pros. Merchant information is confidential and shared for underwriting purposes only.'));
  assert.match(renderHtml(sub), /ALLSTATE FUND PROS · Submission|Allstate Fund Pros · Submission/);
  for (const e of [sub, workflowEmail('Sam', 'S', 'Hello.'), exactEmail('S', 'Hi Sam,\n\nHello.')]) for (const t of [renderText(e), renderHtml(e)]) assert.doesNotMatch(t, /189th|want these emails/);
});

// ---------- New Lender Outreach ----------
test('lenders are never asked for bank statements, and Alex writes', async () => {
  for (const s of stepsOf({ sequence: 'lender_outreach' })) {
    const m = await send('lender_outreach', s.step);
    for (const t of [m.text, seen(m.html)]) {
      assert.doesNotMatch(t, /WHAT I NEED|PDF|statements: |to date|Screenshot|Christine|another look|New look/i, `step ${s.step}`);
      assert.match(t, /Just reply here with any questions\./);
      assert.match(t, /Let's work together, Sam/);
      assert.match(t, /Alex Davydov/);
    }
  }
  assert.match((await send('lender_outreach', 1)).text, /My name is Alex and I am with Allstate Fund Pros/);
});
test('merchants are still asked for their bank statements', async () => {
  for (const sq of ['offer', 'statements', 'renewal']) { const { text } = await send(sq, 1); assert.match(text, /WHAT I NEED\n- Oct–Dec statements: PDF\n- January to date: Screenshot OK/); assert.match(text, /Just reply here with the PDFs\./); }
});

// ---------- phone ----------
test('no sequence email shows another number than Alex\'s, also when another one is saved', async () => {
  assert.equal(PHONE, '(646) 342-8998');
  for (const sq of SEQUENCES) for (const s of stepsOf({ sequence: sq })) {
    const m = await send(sq, s.step, { fill: { Phone: '(212) 555-0199' } });
    assert.deepEqual(numbers(m.text), [PHONE], `${sq} ${s.step}`);
    assert.doesNotMatch(m.text + m.html, /\[Phone\]|516/);
    assert.deepEqual([...new Set((m.html.match(/tel:[^"]+/g) || []))], ['tel:+16463428998']);
  }
  assert.match((await send('offer', 1, { fill: { Phone: '(212) 555-0199' } })).text, /call me at \(646\) 342-8998\./);
});

/** One Email Workflow email, sent by the real sender. */
async function workflow(body: string, subject = 'Hello', fill: any = {}) {
  let out: Sent[] = [];
  const rows: Rows = { nurture_settings: [settings({ fill })], email_workflows: [{ id: 'w1', workspace_id: WS, status: 'active' }], email_workflow_history: [], email_workflow_people: [inWorkflow('p1', 'sam@shop.test', { next: { subject, body } })] };
  await withGmail([], async (sent) => { await runWorkflows(database(rows), WS, async () => 't', Date.now() + 36_000); out = sent; });
  assert.equal(out.length, 1);
  return { ...out[0], history: rows.email_workflow_history[0] };
}
test('Email Workflow: the old office number becomes Alex\'s, however it is written; every other number stays', async () => {
  for (const old of ['(516) 321-0910', '516-321-0910', '516.321.0910', '516 321 0910', '5163210910', '+1 (516) 321-0910', '1-516-321-0910', '+15163210910', '(516)321-0910', '516–321–0910', '516\u00a0321\u00a00910'])
    for (const hi of ['', 'Hi {FIRST-NAME},\n\n']) {
      const m = await workflow(`${hi}Call ${old}. Your lender is at (800) 555-0142, file 95163210910.`, `Call ${old}`);
      assert.ok(m.text.includes('Call (646) 342-8998. Your lender is at (800) 555-0142, file 95163210910.'), `${old}: ${m.text}`);
      assert.equal(m.subject, 'Call (646) 342-8998');
      assert.doesNotMatch(m.html, /Call \+?[\d(]*516/);
    }
});
test('Email Workflow: [Phone] is always Alex\'s number', async () => {
  for (const fill of [{}, { Phone: '(516) 321-0910' }, { Phone: '(212) 555-0199' }]) assert.match((await workflow('Hi {FIRST-NAME},\n\nCall [Phone].', 'Hello', fill)).text, /Call \(646\) 342-8998\./);
});

// ---------- "Documents needed" ----------
async function documentsNeeded(rows: Rows) {
  let out: Sent[] = [];
  await withGmail([], async (sent) => {
    await checkAndAlert(database({ deals: [{ id: 'd1', workspace_id: WS, code: 'D-1', business: 'Shop', contact_name: 'Sam Lee', contact_email: 'Sam@Shop.test', created_at: '2026-12-20', extra: {} }], documents: [], job_items: [], ...rows }), WS, 'd1', { id: 'x', subject: 'App', from: 'a@b.test' });
    out = sent.filter((m) => /sam@shop/i.test(m.to));
  });
  return out;
}
const out = (excluded_reason: string) => ({ nurture_merchants: [inSequence('m1', 'sam@shop.test', { status: 'opted_out', excluded_reason })] });
test('"Documents needed" has Alex\'s number, and is not sent to someone who said stop', async () => {
  const sent = await documentsNeeded({});
  assert.equal(sent.length, 1);
  assert.deepEqual(numbers(sent[0].text), [PHONE]);
  assert.equal((await documentsNeeded(out('Opted out by email reply: asked to stop'))).length, 0);
  assert.equal((await documentsNeeded(out('Opted out by email reply'))).length, 0, 'opted out before the reason was saved');
  assert.equal((await documentsNeeded({ email_workflow_people: [inWorkflow('p1', 'sam@shop.test', { status: 'opted_out', note: 'Asked us to stop emailing' })] })).length, 0);
});
test('"Documents needed" still goes to someone who was only not interested', async () => {
  assert.equal((await documentsNeeded(out('Opted out by email reply: not interested'))).length, 1);
  assert.equal((await documentsNeeded({ email_workflow_people: [inWorkflow('p1', 'sam@shop.test', { status: 'opted_out', note: 'Not interested' })] })).length, 1);
});
