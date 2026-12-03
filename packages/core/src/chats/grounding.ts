/**
 * @file grounding.ts
 * @description Catches made-up specifics in a model's reply. Finds the details a model could
 * only know by reading (emails, phone numbers, links, @handles, ₹ prices) and lists the ones
 * that appear in none of the sources: what its tools returned this turn, the user's messages
 * and earlier replies. Pure string checks, no model call.
 */

export type FactKind = 'email' | 'phone' | 'link' | 'handle' | 'price';

export interface Fact {
  kind: FactKind;
  /** As written in the reply. */
  text: string;
}

/** @mentions that are Noxio's own names, not social handles (node ids are added by the caller). */
const OWN_MENTIONS = new Set(['noxio', 'laptop', 'pc', 'claude', 'auto']);

/**
 * Sites a model may name from general knowledge. Only the bare domain is exempt:
 * a path on them (github.com/some/repo) is still checked.
 */
const WELL_KNOWN = new Set([
  'google.com', 'github.com', 'gitlab.com', 'youtube.com', 'wikipedia.org', 'en.wikipedia.org', 'stackoverflow.com', 'reddit.com',
  'python.org', 'nodejs.org', 'npmjs.com', 'pypi.org', 'microsoft.com', 'apple.com', 'mozilla.org', 'developer.mozilla.org',
  'ollama.com', 'huggingface.co', 'openai.com', 'anthropic.com', 'claude.ai', 'socket.io',
  'instagram.com', 'facebook.com', 'x.com', 'twitter.com', 'linkedin.com', 'whatsapp.com', 'amazon.in', 'amazon.com', 'flipkart.com',
]);

const EMAIL = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/gi;
const URL = /\bhttps?:\/\/[^\s)<>\]"'`*|]+/gi;
const DOMAIN = /\b(?:[a-z0-9-]+\.)+(?:com|in|org|net|io|dev|co|app|ai|me|shop|store|info|biz)\b(?:\/[^\s)<>\]"'`*|]*)?/gi;
const HANDLE = /(?<![\w.@/:])@([a-z0-9_](?:[a-z0-9_.]*[a-z0-9_])?)/gi;
const PHONE = /(?<![\w.])\+?\d[\d\s-]{8,}\d(?!\w|\.\d)/g;
const PRICE = /(?:₹|\brs\.?|\binr)\s?(\d+(?:,\d+)*(?:\.\d+)?)/gi;

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const trimEnd = (s: string) => s.replace(/[.,;:!?'"]+$/, '');

/** A link without protocol, www., trailing punctuation or slash, lowercased. */
function normLink(s: string): string {
  return trimEnd(s.toLowerCase()).replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/+$/, '');
}

/** A number that reads like a phone number: +country code, digit groups with separators, or an Indian mobile. */
function looksLikePhone(m: string): boolean {
  const digits = m.replace(/\D/g, '');
  if (digits.length < 10 || digits.length > 13) return false;
  if (/^\d{4}-\d{2}-\d{2}/.test(m)) return false; // a date (and time)
  return m.startsWith('+') || /\d[\s-]\d/.test(m) || /^[6-9]\d{9}$/.test(digits);
}

/**
 * The checkable details in a reply, each once. Code blocks are skipped (commands and sample
 * code are not claims about the world), and so are handles inside inline code.
 */
export function extractFacts(reply: string, ownNames: string[] = []): Fact[] {
  const out: Fact[] = [];
  const seen = new Set<string>();
  const own = new Set([...OWN_MENTIONS, ...ownNames.map((n) => n.toLowerCase())]);
  const add = (kind: FactKind, text: string) => {
    const key = `${kind}:${text.toLowerCase()}`;
    if (!seen.has(key)) { seen.add(key); out.push({ kind, text }); }
  };
  let rest = reply.replace(/```[\s\S]*?(```|$)/g, ' ');
  // user@host: is an ssh/git address, not an email.
  for (const m of rest.matchAll(EMAIL)) if (rest[m.index! + m[0].length] !== ':') add('email', m[0]);
  rest = rest.replace(EMAIL, ' ');
  for (const m of rest.match(URL) ?? []) add('link', trimEnd(m));
  rest = rest.replace(URL, ' ');
  for (const m of rest.match(DOMAIN) ?? []) { const l = trimEnd(m); if (!WELL_KNOWN.has(normLink(l))) add('link', l); }
  rest = rest.replace(DOMAIN, ' ');
  // Handles: not in inline code, not npm scopes (@types/node), not calls (@decorator(...)).
  const prose = rest.replace(/`[^`\n]*`/g, ' ');
  for (const m of prose.matchAll(HANDLE)) {
    const next = prose[m.index! + m[0].length];
    if (next !== '/' && next !== '(' && !own.has(m[1].toLowerCase())) add('handle', `@${m[1]}`);
  }
  for (const m of rest.match(PRICE) ?? []) add('price', m.trim());
  rest = rest.replace(PRICE, ' ');
  for (const m of rest.match(PHONE) ?? []) if (looksLikePhone(m.trim())) add('phone', m.trim());
  return out;
}

/** Whether one fact appears in the (already lowercased, joined) sources. */
function found(f: Fact, src: string, digits: string): boolean {
  switch (f.kind) {
    case 'email': return src.includes(f.text.toLowerCase());
    case 'link': {
      const l = normLink(f.text);
      if (src.includes(l)) return true;
      // A page path the model saw as a relative link on that site: host and path both appear.
      const slash = l.indexOf('/');
      return slash > 0 && src.includes(l.slice(0, slash)) && src.includes(l.slice(slash));
    }
    case 'handle': return new RegExp(`[@/]${esc(f.text.slice(1).toLowerCase())}(?![\\w-]|\\.\\w)`).test(src);
    case 'phone': return digits.includes(f.text.replace(/\D/g, '').slice(-10));
    case 'price': {
      const n = f.text.replace(/^\D+/, '').replace(/,/g, '').replace(/\.0+$/, '');
      return new RegExp(`(?<![\\d.])${esc(n)}(?![\\d]|\\.\\d)`).test(digits);
    }
  }
}

/** The reply's details that none of the sources contain. */
export function unverifiedFacts(reply: string, sources: string[], ownNames: string[] = []): Fact[] {
  const src = sources.join('\n').toLowerCase();
  // Digits with spaces/dashes/commas between them joined up, for phones and prices.
  const digits = src.replace(/(?<=\d)[\s,-]+(?=\d)/g, '');
  return extractFacts(reply, ownNames).filter((f) => !found(f, src, digits));
}

/** The message that asks the model, once, to check or drop the unsourced details. */
export function groundingNudge(facts: Fact[], canCheck = true): string {
  return [
    `(Noxio check, not from the user) Your reply has details that are not in anything ${canCheck ? 'you read for this message' : 'in this chat'}: ${facts.map((f) => f.text).join(', ')}.`,
    canCheck
      ? 'Before it goes to the user, check them now with your tools (for example read the page that would list them), or write the reply again without them and say you have not checked. Do not guess.'
      : "You can't look things up in this chat, so write the reply again without them and say you haven't checked them; the user can ask a model with tools to look them up. Do not guess.",
    'Write the whole reply again; your earlier draft is not shown to the user.',
  ].join(' ');
}

/** The note added under a reply that still has unsourced details. */
export function unverifiedNote(facts: Fact[]): string {
  return `\n\n---\n⚠ Not found in anything read for this reply, may be wrong: ${facts.map((f) => `\`${f.text}\``).join(', ')}`;
}
