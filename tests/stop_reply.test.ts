// "Stop" and "not interested" end every sequence and Email Workflow of that address, for good, also when the AI is down.
// Then their row in contacts is deleted (and nothing else). Unclear replies only pause, and a person checks.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterEach, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { HOUR, WS, database, gotEmail, inSequence, inWorkflow, iso, letter, settings, withGmail, type Broken, type Rows, type Sent } from './fake_crm.ts';
const { hedged, newText, quoted, refusal } = await import('../lib/email/refusal.ts');
const { checkReplies, importMerchants, tick } = await import('../lib/nurture/engine.ts');
const { importStatements } = await import('../lib/nurture/statements.ts');
const { enrollStages } = await import('../lib/nurture/stages.ts');
const { enrollNewLenders } = await import('../lib/nurture/lenderOutreach.ts');
const { enrollRenewals } = await import('../lib/crm/renewalSequence.ts');
const { runWorkflows } = await import('../lib/workflows/engine.ts');

const g = globalThis as any, SAM = 'sam@shop.test', FROM = `Sam Lee <${SAM}>`;
const FOOTER = 'Allstate Fund Pros, 8007 189th Street, Hollis, NY 11423\nDon\'t want these emails? Reply "stop" and we won\'t email you again.';
const QUOTE = `\n\nOn Mon, Jan 4, 2027 at 10:00 AM Allstate Fund Pros <info@allstatefundpros.com> wrote:\n> Hi Sam,\n> Just reply here with the PDFs.\n> ${FOOTER.replace('\n', '\n> ')}`;
const aiDown = async () => { throw new Error('AI is down'); };
const aiSays = (category: string, more = {}) => async () => ({ category, summary: 'What they said', next_action: 'Do this', refusal: null, refusal_quote: null, ...more });
// a Wednesday: on weekends some sequences wait
beforeEach(() => { g.fakeAi = aiDown; g.told = []; mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-01-06T15:00:00Z') }); });
afterEach(() => mock.timers.reset());

// ---------- the words ----------
const STOP = ['stop', 'STOP.', 'Stop!!', 'Please stop', 'Hi Alex, stop', 'Hi Alex,\nStop\nSam', 'stop please, thanks', 'Please stop sending me these', 'no more emails please', "Don't email me", 'Don’t email me again', 'Don&#39;t contact me',
  'do not contact me again', 'unsubscribe', 'Unsubscribe me', 'please remove me', 'Remove me from your list', 'take me off your list', 'Take us off this mailing list please', 'opt out', 'I want to opt out', 'Stop emailing me', 'Please stop contacting us.',
  'leave me alone', 'I appreciate the offer but please remove me from your list', 'Thank you for your email. Please stop.', 'Not interested. Stop emailing me.', "Don't email me or call me again", 'STOP SENDING ME EMAILS', 'I like you, but please stop'];
const NOT = ['not interested', 'Not interested.', "I'm not interested", 'We are not interested, thank you', 'Hi Alex,\n\nNot interested.\n\nSam Lee\nShop LLC\n(212) 555-0101', 'No thanks', 'No, thank you', 'no thank you!', 'No longer interested', 'Not interested at all', 'Not interested\n\nSent from my iPhone',
  'Thanks but no thanks', 'Not interested in any loans'];
const NEITHER = ['', 'Yes, call me', 'Stop by our office tomorrow', 'Can you stop by on Monday?', 'Not interested in this offer, but what else do you have?', 'Not interested in this offer', 'not right now', 'Not right now, thanks', 'call me next month', 'Call me next month, no thanks for now',
  'No thanks, weekly would be better', 'No thanks on the daily payment. Weekly works for us.', 'No', 'I want to stop the daily payments from my other lender', "Don't call me, I'm at work. Email me the offer", "If you don't contact me by Friday I will go with someone else", 'I am interested, please send the offer. To unsubscribe click here',
  "Don't contact me until next month", "Why didn't you email me?", 'Are you not interested?', 'Stop, but call me next month', 'I was not interested before but I need 50k now', "Please don't email the contract to my partner", 'Yes please. Don\'t stop.', "Don't email me. Text me.", 'Please stop emailing me here, use my new email', "Please don't message me before 9, I'm interested", 'Stop the payment', 'Please remove the fee', 'Not interested. Best rate is 1.2', 'NO THANKS. SEND IT WEEKLY', 'Stop emailing me small offers? I want 100k'];
test('clear words: asked to stop', () => { for (const t of STOP) assert.equal(refusal(t), 'stop', t); });
test('clear words: not interested', () => { for (const t of NOT) assert.equal(refusal(t), 'not_interested', t); });
test('everything else is not a clear refusal', () => { for (const t of NEITHER) assert.equal(refusal(t), null, t); });
test('our own email below their answer does not count, whatever mail program they use', () => {
  const ours = `Hi Sam,\n\nStop\nnot interested\n${FOOTER}`;
  for (const q of [QUOTE, `\n\nOn Monday, January 4, 2027 at 10:00:00 AM EST, Allstate Fund Pros <info@allstatefundpros.com> wrote:\n${ours}`, `\n\nFrom: Allstate Fund Pros <info@allstatefundpros.com>\nSent: Monday\n${ours}`, `\n-----Original Message-----\n${ours}`, `\n________________________________\n${ours}`, `\n${FOOTER}`]) {
    assert.equal(refusal('Yes, call me' + q), null, q); assert.equal(refusal('Please stop' + q), 'stop', q); assert.equal(refusal('No thanks' + q), 'not_interested', q);
    assert.doesNotMatch(newText('Yes, call me' + q), /Reply "stop"/);
  }
  assert.equal(refusal('Yes, call me On Mon, Jan 4, 2027 at 10:00 AM Allstate Fund Pros <info@allstatefundpros.com> wrote: Stop'), null, 'on one line');
});
test('the subject counts when they wrote it themselves', () => {
  assert.equal(refusal('', 'STOP'), 'stop'); assert.equal(refusal('Sam Lee', 'Unsubscribe'), 'stop'); assert.equal(refusal('', 'Not interested'), 'not_interested');
  assert.equal(refusal('Yes, call me', 'Re: Stop'), null);
});
test('the AI must quote their own words, without a "but" or "later"', () => {
  assert.ok(quoted('We are all set, please lose my email.', 'lose  my email')); assert.ok(!quoted('Yes, call me', 'lose my email')); assert.ok(!quoted('Yes, call me', '')); assert.ok(!quoted('Yes' + QUOTE, 'Reply "stop"'));
  assert.ok(hedged('We are all set for now')); assert.ok(hedged('Not for us, but what else is there?')); assert.ok(!hedged('We are all set'));
});

// ---------- one reply, all sequences and workflows ----------
const contact = (id: string, email: string, more = {}) => ({ id, workspace_id: WS, code: id, name: 'Sam Lee', company: 'Shop', email, ...more });
/** Sam is in two sequences and two workflows; Ann is somebody else. */
const world = (more: Rows = {}): Rows => ({ nurture_settings: [settings()], nurture_events: [], audit_log: [], do_not_call: [],
  nurture_merchants: [inSequence('m1', SAM), inSequence('m2', SAM, { sequence: 'declined', last_contact_at: iso(-30 * HOUR) }), inSequence('m3', 'ann@other.test', { phone: '(212) 555-0177' })],
  email_workflows: [{ id: 'w1', workspace_id: WS, status: 'active' }, { id: 'w2', workspace_id: WS, status: 'active' }],
  email_workflow_people: [inWorkflow('p1', SAM, { next: { subject: 'W1', body: 'Hello' } }), inWorkflow('p2', SAM, { workflow_id: 'w2', status: 'paused' }), inWorkflow('p3', 'ann@other.test', { next: null })],
  email_workflow_history: [gotEmail('p1')],
  contacts: [contact('c1', SAM), contact('c2', ' Sam@Shop.TEST '), contact('c3', 'ann@other.test'), contact('c4', SAM, { workspace_id: 'ws2' }), contact('c5', 'xsam@shop.test'), contact('c6', `${SAM}, other@shop.test`), contact('c7', 'sam@shop_test')],
  deals: [{ id: 'd1', workspace_id: WS, code: 'D-1', business: 'Shop', contact_email: SAM, stage: 'DOC' }], leads: [{ id: 'l1', workspace_id: WS, email: SAM }], lenders: [{ id: 'k1', workspace_id: WS, email: SAM, active: true }], documents: [{ id: 'f1', deal_id: 'd1' }], ...more });
async function run(rows: Rows, inbox: any[], { broken, times = 1, workflows = false }: { broken?: Broken; times?: number; workflows?: boolean } = {}) {
  const db = database(rows, broken), all: Sent[] = []; let last: any, asked: string[] = [];
  await withGmail(inbox, async (sent, q) => {
    for (let i = 0; i < times; i++) { if (workflows) await runWorkflows(db, WS, async () => 't', Date.now() + 36_000); last = await tick(db, WS, 't', 'info@test'); }
    all.push(...sent); asked = q;
  });
  return { to: all.map((m) => m.to), last, asked, db };
}
const status = (rows: Rows, table: string) => Object.fromEntries(rows[table].map((r) => [r.id, r.status]));
const KEPT = ['deals', 'leads', 'lenders', 'documents', 'email_workflows'];

for (const [text, reason, note, dnc] of [['Please stop' + QUOTE, 'Opted out by email reply: asked to stop', 'Asked us to stop emailing', 1], ['Not interested, thanks' + QUOTE, 'Opted out by email reply: not interested', 'Not interested', 0]] as const)
  for (const ai of ['down', 'wrong']) test(`"${text.split('\n')[0]}" with the AI ${ai}: two sequences and both workflows end, and the contact is deleted`, async () => {
    g.fakeAi = ai === 'down' ? aiDown : aiSays('Interested');
    const rows = world(), before = structuredClone(rows);
    const r = await run(rows, [letter('in1', FROM, text)], { times: 2 });
    assert.equal(r.last.error, undefined);
    assert.deepEqual(r.to, ['ann@other.test'], 'only Ann gets her email');
    assert.deepEqual(status(rows, 'nurture_merchants'), { m1: 'opted_out', m2: 'opted_out', m3: 'active' });
    assert.deepEqual(status(rows, 'email_workflow_people'), { p1: 'opted_out', p2: 'opted_out', p3: 'active' });
    for (const id of ['m1', 'm2']) { const m = rows.nurture_merchants.find((x) => x.id === id); assert.equal(m.excluded_reason, reason); assert.equal(m.next_send_at, null); }
    for (const id of ['p1', 'p2']) assert.equal(rows.email_workflow_people.find((x) => x.id === id).note, note);
    assert.deepEqual(rows.contacts.map((c) => c.id), ['c3', 'c4', 'c5', 'c6', 'c7']);
    assert.equal(rows.audit_log.length, 2); // c1 and c2 are the same address
    for (const a of rows.audit_log) { assert.equal(a.workspace_id, WS); assert.match(a.action, /Contact Sam Lee .*deleted/i); assert.ok(a.action.includes(reason.split(': ')[1])); assert.equal(a.entity, 'contact'); }
    assert.equal(rows.do_not_call.length, dnc); if (dnc) assert.equal(rows.do_not_call[0].phone, '2125550101');
    for (const t of KEPT) assert.deepEqual(rows[t], before[t], t);
    assert.ok(r.db.calls.every((c: any) => c.act !== 'delete' || c.table === 'contacts'));
    assert.equal(rows.nurture_events.filter((e) => e.direction === 'in').length, 1);
    assert.equal(rows.email_workflow_history.filter((h) => h.kind === 'opted_out').length, 2);
  });

test('read by the Email Workflow check first: the same result', async () => {
  for (const text of ['Hello Alex, please stop', 'No thanks']) {
    const rows = world();
    const r = await run(rows, [letter('in1', FROM, text + QUOTE)], { workflows: true });
    assert.deepEqual(r.to, ['ann@other.test']);
    assert.deepEqual(status(rows, 'nurture_merchants'), { m1: 'opted_out', m2: 'opted_out', m3: 'active' });
    assert.deepEqual(status(rows, 'email_workflow_people'), { p1: 'opted_out', p2: 'opted_out', p3: 'active' });
    assert.ok(!rows.contacts.some((c) => c.id === 'c1')); assert.equal(rows.audit_log.length, 2);
  }
});
test('Email Workflow: the whole reply is read, not only the short preview', async () => {
  const long = 'Thank you for the information about the funding and for all the time you took to explain it to me last week on the phone. My partner and I looked at everything together on Sunday. Please remove me from your list.';
  const rows = world({ nurture_merchants: [] }), mail = { ...letter('in1', FROM, long), snippet: long.slice(0, 120) };
  await run(rows, [mail], { workflows: true });
  assert.equal(rows.email_workflow_people[0].status, 'opted_out');
});
test('Email Workflow: an ordinary reply still only stops that workflow, and nothing is deleted', async () => {
  g.fakeAi = aiSays('Wants More Information');
  const rows = world({ nurture_merchants: [] });
  await withGmail([letter('in1', FROM, 'Not interested in this offer, but what else do you have?')], async () => { await runWorkflows(database(rows), WS, async () => 't', Date.now() + 1000); });
  assert.deepEqual(rows.contacts.length, 7); assert.equal(rows.audit_log.length, 0); assert.ok(!rows.email_workflow_people.some((p) => p.status === 'opted_out'));
});

for (const state of ['finished', 'paused', 'replied', 'stopped', 'removed']) test(`"stop" from someone who is only in an Email Workflow, now ${state}`, async () => {
  const rows = world({ nurture_merchants: [], deals: [], email_workflow_people: [inWorkflow('p1', SAM, { status: state })] });
  const r = await run(rows, [letter('in1', FROM, 'Stop')]);
  assert.deepEqual(r.last.replies?.errors, [], JSON.stringify(r.last));
  assert.equal(rows.email_workflow_people[0].status, 'opted_out'); assert.ok(!rows.contacts.some((c) => c.id === 'c1'));
});
test('opted out in an Email Workflow: the sequence does not send', async () => {
  const rows = world({ email_workflow_people: [inWorkflow('p1', SAM, { status: 'opted_out', note: 'Asked us to stop emailing' })] });
  const r = await run(rows, []);
  assert.deepEqual(r.to, ['ann@other.test']); assert.equal(status(rows, 'nurture_merchants').m1, 'opted_out');
});
test('the opt-out lists cannot be read: nothing is sent to that person', async () => {
  const rows = world(); let reads = 0;
  const r = await run(rows, [], { broken: (t, a) => t === 'email_workflow_people' && a === 'select' && ++reads > 0 });
  assert.deepEqual(r.to, []); assert.match(r.last.send.errors.join(), /email_workflow_people select is broken/);
});
test('they write again after "stop": still opted out, the reason stays, a person can read it', async () => {
  const rows = world();
  await run(rows, [letter('in1', FROM, 'Stop', { ago: 2 * HOUR })]);
  g.fakeAi = aiSays('Interested');
  await run(rows, [letter('in1', FROM, 'Stop', { ago: 2 * HOUR }), letter('in2', FROM, 'Did you get my message?')]);
  const m = rows.nurture_merchants[0];
  assert.deepEqual([m.status, m.excluded_reason, m.next_send_at], ['opted_out', 'Opted out by email reply: asked to stop', null]);
  assert.equal(rows.nurture_events.filter((e) => e.direction === 'in').length, 2);
});
test('"not interested" first and "stop" later: the reason becomes "asked to stop"; the other way round it stays', async () => {
  const rows = world();
  await run(rows, [letter('in1', FROM, 'Not interested', { ago: 2 * HOUR })]);
  assert.equal(rows.do_not_call.length, 0);
  await run(rows, [letter('in2', FROM, 'Stop')]);
  assert.equal(rows.nurture_merchants[0].excluded_reason, 'Opted out by email reply: asked to stop'); assert.equal(rows.do_not_call.length, 1);
  await run(rows, [letter('in3', FROM, 'Not interested', { ago: 1000 })]);
  assert.equal(rows.nurture_merchants[0].excluded_reason, 'Opted out by email reply: asked to stop');
  assert.ok(rows.email_workflow_people.filter((p) => p.email === SAM).every((p) => p.note === 'Asked us to stop emailing'));
});

// ---------- the AI, when the words are not enough ----------
test('the AI understands it and quotes their words: the same as the words themselves', async () => {
  g.fakeAi = aiSays('Opted Out', { refusal: 'stop', refusal_quote: 'lose my email' });
  const a = world(); await run(a, [letter('in1', FROM, 'We are all set, please lose my email.')]);
  assert.equal(a.nurture_merchants[1].status, 'opted_out'); assert.equal(a.nurture_merchants[0].excluded_reason, 'Opted out by email reply: asked to stop'); assert.ok(!a.contacts.some((c) => c.id === 'c1'));
  g.fakeAi = aiSays('Not Interested', { refusal: 'not_interested', refusal_quote: 'we do not want any funding' });
  const b = world(); await run(b, [letter('in1', FROM, 'Hello, we do not want any funding.')]);
  assert.equal(b.nurture_merchants[0].excluded_reason, 'Opted out by email reply: not interested'); assert.equal(b.do_not_call.length, 0);
});
const unclear: [string, string, () => Promise<any>][] = [
  ['the AI is down', 'Hmm, I do not know about these messages', aiDown],
  ['the AI says it is not clear', 'Enough already', aiSays('Unclear / Needs Human Review', { refusal: 'unclear' })],
  ['the AI says stop without their words', 'Enough already', aiSays('Opted Out', { refusal: 'stop', refusal_quote: 'please stop' })],
  ['the AI says not interested, but there is a "but"', 'This is not for us, but what else is there?', aiSays('Not Interested', { refusal: 'not_interested', refusal_quote: 'This is not for us' })]];
for (const [name, text, ai] of unclear) test(`not clear (${name}): everything is paused, a person checks, nothing is deleted`, async () => {
  g.fakeAi = ai;
  const rows = world(), before = structuredClone(rows);
  const r = await run(rows, [letter('in1', FROM, text)], { times: 2 });
  assert.deepEqual(r.to, ['ann@other.test']);
  assert.deepEqual(status(rows, 'nurture_merchants'), { m1: 'replied', m2: 'paused', m3: 'active' });
  assert.equal(rows.nurture_merchants[0].reply_category, 'Unclear / Needs Human Review');
  assert.deepEqual(status(rows, 'email_workflow_people'), { p1: 'paused', p2: 'paused', p3: 'active' });
  for (const t of ['contacts', 'audit_log', 'do_not_call', ...KEPT]) assert.deepEqual(rows[t], before[t], t);
});
const asToday: [string, string, string][] = [['Not interested in this offer, but what else do you have?', 'Wants More Information', 'replied'], ['Not right now', 'Follow Up Later', 'follow_up'], ['Call me next month', 'Follow Up Later', 'follow_up'], ['Yes, call me', 'Interested', 'interested'], ['The rate is too high', 'Declined', 'stopped']];
for (const [text, category, now] of asToday) test(`"${text}" works as before`, async () => {
  g.fakeAi = aiSays(category);
  const rows = world(), before = structuredClone(rows);
  await run(rows, [letter('in1', FROM, text)]);
  assert.equal(rows.nurture_merchants[0].status, now); assert.equal(rows.nurture_merchants[0].excluded_reason, null); assert.equal(rows.nurture_merchants[1].status, 'active');
  assert.deepEqual(rows.email_workflow_people, before.email_workflow_people); assert.deepEqual(rows.contacts, before.contacts); assert.equal(rows.audit_log.length, 0);
});
test('the AI never sees our footer, and is asked about a refusal', async () => {
  let prompt = ''; g.fakeAi = async (p: string) => { prompt = p; return aiSays('Interested')(); };
  await run(world(), [letter('in1', FROM, 'Yes, call me' + QUOTE)]);
  assert.match(prompt, /Yes, call me/); assert.match(prompt, /refusal_quote/); assert.doesNotMatch(prompt, /want these emails/);
});

// ---------- who wrote it ----------
test('only the sender\'s exact address counts', async () => {
  for (const from of ['"sam@shop.test" <bob@else.test>', "o'sam@shop.test", 'x.sam@shop.test']) {
    const rows = world(); await run(rows, [letter('in1', from, 'Stop')]);
    assert.equal(rows.nurture_merchants[0].status, 'active', from); assert.equal(rows.contacts.length, 7, from);
  }
});
test('someone we never emailed: "stop" counts, "no thanks" (about something else) does not', async () => {
  const people = () => ({ nurture_merchants: [inSequence('m1', SAM, { emails_sent: 0, last_contact_at: null, status: 'not_started', next_send_at: null })], email_workflow_people: [], email_workflow_history: [] });
  const a = world(people()); await run(a, [letter('in1', FROM, 'Stop')]); assert.equal(a.nurture_merchants[0].status, 'opted_out');
  const b = world(people()); await run(b, [letter('in1', FROM, 'No thanks')]); assert.equal(b.nurture_merchants[0].status, 'not_started'); assert.equal(b.contacts.length, 7);
});
test('Spam and Trash are read too', async () => { assert.match((await run(world(), [])).asked.find((q) => /from%3Ame|from:me/.test(q))!, /includeSpamTrash=true/); });

// ---------- when something cannot be saved ----------
for (const table of ['nurture_merchants', 'email_workflow_people']) test(`the opt-out cannot be saved (${table}): the contact stays, no email goes out, and the reply is read again`, async () => {
  const rows = world(); let down = true;
  const was = rows.nurture_settings[0].replies_checked_at = iso(-2 * HOUR);
  const broken: Broken = (t, a, v) => down && t === table && a === 'update' && v.status === 'opted_out';
  const r = await run(rows, [letter('in1', FROM, 'Stop')], { broken });
  assert.equal(rows.contacts.length, 7); assert.equal(rows.audit_log.length, 0); assert.ok(!r.to.includes(SAM));
  assert.equal(rows.nurture_settings[0].replies_checked_at, was); assert.match(r.last.replies.errors.join(), /is broken/);
  down = false; await run(rows, [letter('in1', FROM, 'Stop')]);
  assert.equal(rows.nurture_merchants[0].status, 'opted_out'); assert.ok(!rows.contacts.some((c) => c.id === 'c1')); assert.notEqual(rows.nurture_settings[0].replies_checked_at, was);
});
test('the database saves nothing and gives no error: the contact stays and the reply is read again', async () => {
  const rows = world(), was = rows.nurture_settings[0].replies_checked_at = iso(-2 * HOUR);
  const r = await run(rows, [letter('in1', FROM, 'Stop')], { broken: (_t, a, v) => (a === 'update' && v.status === 'opted_out' ? 'silent' : false) });
  assert.equal(rows.contacts.length, 7); assert.equal(rows.audit_log.length, 0); assert.ok(!r.to.includes(SAM));
  assert.match(r.last.replies.errors.join(), /was not saved/); assert.equal(rows.nurture_settings[0].replies_checked_at, was);
});
test('an ordinary reply while the opt-out list cannot be read: it is read again, not lost', async () => {
  g.fakeAi = aiSays('Interested');
  const rows = world(), inbox = [letter('in1', FROM, 'Yes, call me')], since = new Date(Date.now() - 2 * HOUR); let reads = 0;
  // the first read (who is this?) works, the second (did they opt out?) does not
  await withGmail(inbox, async () => {
    const r = await checkReplies(database(rows, (t, a) => t === 'email_workflow_people' && a === 'select' && ++reads === 2), WS, 't', since);
    assert.deepEqual(r.failed, [SAM]); assert.equal(rows.nurture_merchants[0].status, 'active');
    await checkReplies(database(rows), WS, 't', since);
  });
  assert.equal(rows.nurture_merchants[0].status, 'interested');
});
test('the contact cannot be deleted: the opt-out is kept and the deletion is tried again', async () => {
  const rows = world(); let down = true;
  await run(rows, [letter('in1', FROM, 'Stop')], { broken: (t, a) => down && t === 'contacts' && a === 'delete' });
  assert.equal(rows.nurture_merchants[0].status, 'opted_out'); assert.equal(rows.contacts.length, 7); assert.equal(rows.audit_log.length, 0);
  down = false; await run(rows, [letter('in1', FROM, 'Stop')]);
  assert.equal(rows.contacts.length, 5); assert.equal(rows.audit_log.length, 2);
});

// ---------- never added again ----------
const gone = { nurture_merchants: [inSequence('m1', SAM, { source_key: 'missed_payments:x', status: 'opted_out', excluded_reason: 'Opted out by email reply: not interested', next_send_at: null })], email_workflow_people: [] };
const goneFromWorkflow = { nurture_merchants: [], email_workflow_people: [inWorkflow('p1', SAM, { status: 'opted_out', note: 'Not interested' })] };
const H = ['Business Name', 'Owner', 'Email', 'Phone', 'Offer Details', 'Status / Notes', 'Decline Type', 'Recovery Status', 'Contact Restriction', 'Deal Date'];
const sheet = () => ({ values: [H, ['Shop', 'Sam Lee', SAM, '', 'Kick $20,000', '', '', '', '', '2026-12-01'], ['New Co', 'Zed', 'zed@new.test', '', 'Kick $30,000', '', '', '', '', '2026-12-01']] });
const importing = (): Rows => ({ pipeline_stages: [{ workspace_id: WS, key: 'DEC', kind: 'lost' }], documents: [], submissions: [],
  leads: [SAM, 'zed@new.test'].map((email, i) => ({ id: 'l' + i, workspace_id: WS, code: 'L' + i, business: 'B' + i, name: 'N', email, phone: '', source: 'Website', status: 'New', created_at: iso(-HOUR) })),
  lenders: [SAM, 'zed@new.test'].map((email, i) => ({ id: 'k' + i, workspace_id: WS, code: 'K' + i, name: 'Lender ' + i, contact: '', email, active: true })),
  deals: [SAM, 'zed@new.test'].map((contact_email, i) => ({ id: 'd' + i, workspace_id: WS, code: 'D-' + i, business: 'Deal ' + i, contact_email, contact_name: 'N', stage: 'DEC', amount: 0 })),
  fundings: [SAM, 'zed@new.test'].map((contact_email, i) => ({ id: 'f' + i, workspace_id: WS, code: 'F' + i, deal_id: 'r' + i, amount: 1, funded_at: iso(-999 * HOUR), renewal_date: '2026-12-01', deals: { id: 'r' + i, code: 'R' + i, business: 'R' + i, contact_email, stage: 'RNW' } })) });
const ways: [string, (db: any) => Promise<any>][] = [['offer sheet', (db) => importMerchants(db, WS, 't')], ['statements import', (db) => importStatements(db, WS, 't')], ['stage sequences', (db) => enrollStages(db, WS)], ['renewals', (db) => enrollRenewals(db, WS)], ['new lenders', (db) => enrollNewLenders(db, WS)]];
for (const [name, add] of ways) for (const [where, opted] of [['a sequence', gone], ['an Email Workflow', goneFromWorkflow]] as const) test(`${name}: someone who opted out in ${where} is not added again`, async () => {
  g.fakeSheet = (u: string) => (/A1:P3000/.test(u) ? sheet() : { values: [] });
  const rows = { ...world(), ...importing(), ...structuredClone(opted) } as Rows, had = rows.nurture_merchants.length;
  await add(database(rows));
  const added = rows.nurture_merchants.slice(had).map((m) => m.email);
  assert.ok(added.length > 0 && added.every((e) => e === 'zed@new.test'), String(added));
});
for (const [name, add, sequence] of [['offer sheet', ways[0][1], 'offer'], ['statements import', ways[1][1], 'statements']] as const) test(`${name}: an opted-out row keeps its status and the real reason`, async () => {
  g.fakeSheet = (u: string) => (/A1:P3000/.test(u) ? sheet() : { values: [] });
  const rows = { ...world(), ...importing(), ...structuredClone(gone) } as Rows; Object.assign(rows.nurture_merchants[0], { source_key: SAM, sequence });
  await add(database(rows));
  const m = rows.nurture_merchants.find((x) => x.id === 'm1');
  assert.deepEqual([m.status, m.excluded_reason, m.next_send_at], ['opted_out', 'Opted out by email reply: not interested', null]);
});
