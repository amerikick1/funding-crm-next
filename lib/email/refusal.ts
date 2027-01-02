// What someone means when they answer one of our emails: a clear "stop", a clear "not interested", or anything else (null).
// Only plain words, no AI, so it also works when the AI is down. When in doubt the answer is null: a clear refusal ends
// every email for that address and deletes their contact, so it must never be a guess.
export type Refusal = 'stop' | 'not_interested';

const plain = (s: string) => String(s || '').replace(/&#39;|&rsquo;|&lsquo;|[‘’ʼ`]/g, "'").replace(/&quot;|[“”]/g, '"').replace(/&nbsp;|\u00a0/g, ' ').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&').replace(/\r/g, '');
const OUR_LINE = new RegExp(`don't want these emails\\? reply "?stop"? and we won't email you again\\.?`.replace(/ /g, '[\\s>]+'), 'gi');
/** Without our own "Reply stop" line, which is in every email they answer. */
export const withoutOurLine = (text: string) => plain(text).replace(OUR_LINE, '');

/** Only what they wrote now: our email below it is left out. */
export function newText(text: string) {
  const t = withoutOurLine(text);
  const ends = [/(^|\s)On\s(?:[^\n]|\n(?!\n)){5,250}?\bwrote:/, /^[ \t>*]*-{2,}\s*(original|forwarded) message/im, /^\s*_{8,}/m, /^[ \t*]*From:[* \t]*\S/m].map((r) => t.search(r)).filter((i) => i >= 0);
  return t.slice(0, Math.min(t.length, ...ends)).split('\n').filter((l) => !/^\s*>/.test(l)).join('\n').trim();
}

const LATER = /\b(right now|for now|just now|at (the|this) (moment|time|point)|currently|not yet|until|till|unless|except|instead|later|(next|another|few|couple( of)?) (day|week|month|quarter|year|time)s?|check back|circle back|reach out|follow up)\b/i;
const BUT = /\b(but|however|although|though)\b/i;
/** A "but", a "later" or a question: not a clear refusal. */
export const hedged = (text: string) => { const t = newText(text); return LATER.test(t) || BUT.test(t) || t.includes('?'); };
/** The AI must show the words they really wrote. "No" alone is too short to be clear. */
export function quoted(text: string, quote: unknown) {
  const flat = (s: string) => plain(s).replace(/\s+/g, ' ').trim().toLowerCase();
  const q = flat(String(quote ?? '')).replace(/^["']+|["']+$/g, '');
  return q.length >= 4 && flat(newText(text)).includes(q);
}

const POLITE = '(?:(?:please|pls|plz|kindly|just|ok|okay|so|and) )*';
// a whole sentence that says nothing but stop: "stop", "please stop sending me these", not "stop by our office"
const STOP_ONLY = new RegExp(`^(?:(?:hi|hello|hey|dear) \\w+ )?${POLITE}(?:stop|unsubscribe)(?: (?:me|us|it|this|now|please|all|these|those|the|any|your|e-?mails?|everything|sending|from|list|mailing|messages?|contacting|e-?mailing|messaging|texting|again|anymore|any|more|immediately|here|thanks?|thank|you))*$`, 'i');
const OPT_OUT = new RegExp(`^${POLITE}(?:(?:i|we)(?:'d like| would like| want| wish) to )?(?:be )?(?:opt(?:ing)?[ -]?out|unsubscribed?|removed)(?: (?:of|from|me|us|this|these|your|the|all|mailing|list|e-?mails?|please|now))*$`, 'i');
const MAIL = '(?:e-?mails?|messages?|mail|spam)';
const STOP_SAID = [
  new RegExp(`(?<!\\b(?:if|you|they|he|she|why|i|we) )\\b(?:do not|don't|never) (?:ever )?(?:contact|e-?mail|message|text) (?:me|us)\\b`, 'gi'),
  new RegExp(`\\bstop (?:contacting|e-?mailing|messaging|texting|spamming) (?:me|us)\\b`, 'gi'),
  new RegExp(`\\bstop (?:sending|with) (?:(?:me|us|these|those|the|this|any|your|all|more) )*${MAIL}\\b`, 'gi'),
  /\b(?:take|remove) (?:me|us|my (?:e-?mail|address|name)) (?:off|from)\b/gi, /\bopt (?:me|us) out\b/gi, /\bleave (?:me|us) alone\b/gi,
  new RegExp(`\\bno more (?:of )?(?:(?:these|those|your) )?${MAIL}\\b`, 'gi'),
];
const REMOVE_ONLY = new RegExp(`^${POLITE}remove (?:me|us)(?: (?:please|now|thanks?|thank|you))*$`, 'i');
const WANTS = /\b(?:i|we)(?:'m| am|'re| are)? (?:still |also |really |do )?(?:interested|need (?!you to)|want (?!to (?:opt|unsub|be removed|stop)|you to|out\b|off\b|no\b|nothing))/i;
/** They want to hear from us in another way, so it is not the end. */
const OTHER_WAY = /(?<!\b(?:not|don't|never|stop|or|and) )\b(?:call|text|phone|reach) me\b|\b(?:use|write to) (?:my|this|the)\b|\b(?:new|other|different) (?:e-?mail|address|number)\b/i;

const ABOUT = '(?: (?:at all|anymore|any more|any longer|please|thanks?|thank you|sorry|in (?:any|your) (?:offers?|loans?|funding|services?|products?|programs?)|in (?:funding|financing|loans?|a loan|anything)))*';
const NOT_ONLY = new RegExp(`^(?:(?:hi|hello|hey|dear) \\w+ )?(?:(?:sorry|thanks|thank you|ok|okay|and|we|i|am|are|we're|i'm|im|really|definitely|just|simply|at all) )*(?:not|no longer) interested${ABOUT}$`, 'i');
const NO_THANKS = /^(?:(?:thanks|thank you) but )?no (?:thanks|thank you|thank u|thx)(?: (?:at all|sorry|alex|sir))*$/i;
// what may stand next to "not interested" without changing it
const NEUTRAL = /^(?:(?:hi|hello|hey|dear|good (?:morning|afternoon|evening))(?: \w+){0,3}|(?:many )?(?:thanks|thank you|thx)(?: (?:so much|very much|again|anyway|though|you|alex|for (?:your|the) (?:e-?mail|time|offer|help|interest|message|information)))*|sorry|best|regards|(?:best|kind|warm) (?:regards|wishes)|sincerely|cheers|have a (?:good|great|nice) (?:one|day|week|weekend)|good luck|alex|(?:we are|we're|i am|i'm|we|i)? ?(?:all set|all good)|(?:i|we) (?:already )?(?:have|got|found) (?:funding|financing)(?: already)?|sent from my .*|sent from .{1,20} (?:for|on) .*|get outlook for .*)$/i;
const POSITIVE = /\b(?:yes|yeah|sure|interested|call|need|want|send|weekly|daily|monthly|maybe|tomorrow|today|better|offer|more|less|lower|higher)\b/i;
/** Looks like a line of a signature: a name, company, address or number. */
const signature = (s: string, shouting: boolean) => !shouting && !POSITIVE.test(s) && s.split(' ').length <= 6 && s.split(' ').every((w) => !/^[a-z]/.test(w));

/** What they clearly said. The subject counts when it is their own ("Unsubscribe"), not an answer to ours ("Re: ..."). */
export function refusal(text: string, subject = ''): Refusal | null {
  const own = subject && !/^\s*(re|fwd?|aw|sv)\s*:/i.test(subject) ? plain(subject) + '\n' : '';
  const t = (own + newText(text)).replace(/\bno,\s+(?=thank)/gi, 'no ').trim();
  if (!t) return null;
  const parts = t.replace(/\S+@\S+|https?:\S+/g, ' ').split(/[\n.!?;,|–—]+/).map((s) => s.replace(/["()*]/g, ' ').replace(/\s+/g, ' ').trim()).filter((s) => /[a-z]/i.test(s));
  const stops = parts.map((s) => s.replace(/^but /i, '')).filter((s) => STOP_ONLY.test(s) || OPT_OUT.test(s) || REMOVE_ONLY.test(s));
  const at = Math.max(-1, ...stops.map((s) => t.lastIndexOf(s.split(' ')[0])), ...STOP_SAID.flatMap((r) => [...t.matchAll(r)].map((m) => m.index)));
  // "I like you, but please stop" is clear; "please stop, but call me next month" is not
  if (at >= 0) return LATER.test(t) || BUT.test(t.slice(at)) || WANTS.test(t) || OTHER_WAY.test(t) ? null : 'stop';
  if (LATER.test(t) || t.includes('?')) return null;
  const no = (s: string) => NOT_ONLY.test(s) || NO_THANKS.test(s), shouting = t === t.toUpperCase();
  return parts.some(no) && parts.every((s) => no(s) || NEUTRAL.test(s) || signature(s, shouting)) ? 'not_interested' : null;
}
