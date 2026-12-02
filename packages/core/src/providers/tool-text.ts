/**
 * @file tool-text.ts
 * @description Recovers tool calls that a model wrote into its answer as text
 * instead of making a real call. Small Gemma models sometimes do this with
 * their own call syntax, which Ollama then fails to pick up, e.g.
 *
 *   glob{pattern:<|"|>*<|"|>,path:<|"|>src<|"|>}
 *   <|tool_call>call:read{filePath:<|"|>a.txt<|"|>}<tool_call|>
 *
 * The filter sits on the streamed answer only when the request has tools. Text
 * passes straight through, except a short tail that could be the start of such
 * a call (a tool name right after a word break), which waits for the next
 * piece. A complete call whose arguments parse becomes a real tool call;
 * anything that doesn't parse is sent on unchanged as text.
 */

export interface RecoveredCall {
  name: string;
  /** The arguments as a JSON string, as in OpenAI tool calls. */
  arguments: string;
}

const STR = '<|"|>';
const OPEN = '<|tool_call>';
const CLOSE = '<tool_call|>';
/** Calls longer than this are not calls: give the text back. */
const MAX_CALL = 50_000;

/** Gemma-style arguments (bare keys, <|"|>-quoted strings) → a JSON object string, or null. */
export function gemmaArgsToJson(body: string): string | null {
  let out = '';
  let i = 0;
  while (i < body.length) {
    if (body.startsWith(STR, i)) {
      const end = body.indexOf(STR, i + STR.length);
      if (end < 0) return null;
      out += JSON.stringify(body.slice(i + STR.length, end));
      i = end + STR.length;
      continue;
    }
    const c = body[i];
    if (c === '"') {
      // An ordinary JSON string: copy it whole.
      let j = i + 1;
      while (j < body.length && body[j] !== '"') j += body[j] === '\\' ? 2 : 1;
      if (j >= body.length) return null;
      out += body.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    const word = /^[A-Za-z_$][\w$-]*/.exec(body.slice(i, i + 200));
    if (word) {
      const after = body.slice(i + word[0].length).trimStart();
      if (after.startsWith(':')) out += JSON.stringify(word[0]); // a bare key
      else out += word[0]; // true / false / null
      i += word[0].length;
      continue;
    }
    out += c;
    i++;
  }
  try {
    const v = JSON.parse(out);
    return v && typeof v === 'object' && !Array.isArray(v) ? JSON.stringify(v) : null;
  } catch {
    return null;
  }
}

/** Where the `{...}` that starts at `from` ends (index after the closing brace), or -1 if not yet. */
function braceEnd(s: string, from: number): number {
  let depth = 0;
  let i = from;
  while (i < s.length) {
    if (s.startsWith(STR, i)) {
      const end = s.indexOf(STR, i + STR.length);
      if (end < 0) return -1;
      i = end + STR.length;
      continue;
    }
    const c = s[i];
    if (c === '"') {
      let j = i + 1;
      while (j < s.length && s[j] !== '"') j += s[j] === '\\' ? 2 : 1;
      if (j >= s.length) return -1;
      i = j + 1;
      continue;
    }
    if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return i + 1;
    i++;
  }
  return -1;
}

const isWord = (c: string | undefined) => !!c && /[\w$]/.test(c);

/** Streams answer text through, turning written-out calls to known tools into real ones. */
export class ToolTextFilter {
  private buf = '';
  /** Just recovered a call: drop Gemma's closing <tool_call|> if it follows. */
  private afterCall = false;
  private starts: string[];
  private longest: number;
  readonly calls: RecoveredCall[] = [];

  constructor(toolNames: string[]) {
    const names = [...new Set(toolNames.filter((n) => /^[\w.-]+$/.test(n)))];
    this.starts = names.flatMap((n) => [`${n}{`, `call:${n}{`, `${OPEN}call:${n}{`, `${OPEN}${n}{`]);
    this.longest = Math.max(0, ...this.starts.map((s) => s.length));
  }

  get active(): boolean {
    return this.starts.length > 0;
  }

  /** Adds a piece of answer text; returns the text that is safe to show now. */
  push(text: string): string {
    this.buf += text;
    return this.drain(false);
  }

  /** The end of the answer: returns whatever text is left. */
  end(): string {
    return this.drain(true);
  }

  private drain(final: boolean): string {
    let out = '';
    for (;;) {
      if (this.afterCall) {
        const lead = this.buf.trimStart();
        if (lead.startsWith(CLOSE)) {
          this.buf = lead.slice(CLOSE.length);
          this.afterCall = false;
        } else if (!final && CLOSE.startsWith(lead)) {
          return out; // might still be the closing tag: wait for more
        } else this.afterCall = false;
      }
      const hit = this.findStart();
      if (!hit) break;
      const end = braceEnd(this.buf, hit.brace);
      if (end < 0) {
        if (!final && this.buf.length - hit.at < MAX_CALL) {
          // Still being written: show what came before it, keep the rest.
          out += this.buf.slice(0, hit.at);
          this.buf = this.buf.slice(hit.at);
          return out;
        }
        break; // never closed: it's just text
      }
      const args = gemmaArgsToJson(this.buf.slice(hit.brace, end));
      if (args === null) {
        // Looked like a call but isn't one: pass it on as text and keep looking after it.
        out += this.buf.slice(0, end);
        this.buf = this.buf.slice(end);
        continue;
      }
      this.calls.push({ name: hit.name, arguments: args });
      out += this.buf.slice(0, hit.at).replace(/[ \t]+$/, '');
      this.buf = this.buf.slice(end);
      this.afterCall = true;
    }
    if (final) {
      out += this.buf;
      this.buf = '';
      return out;
    }
    // Hold back a tail that could still grow into the start of a call.
    const keep = this.partialTail();
    out += this.buf.slice(0, this.buf.length - keep);
    this.buf = this.buf.slice(this.buf.length - keep);
    return out;
  }

  /** The first complete call opener in the buffer (at a word break). */
  private findStart(): { at: number; brace: number; name: string } | undefined {
    let best: { at: number; brace: number; name: string } | undefined;
    for (const s of this.starts) {
      let from = 0;
      for (;;) {
        const at = this.buf.indexOf(s, from);
        if (at < 0) break;
        if (!isWord(this.buf[at - 1]) || s.startsWith('<')) {
          if (!best || at < best.at) {
            const name = s.replace(OPEN, '').replace(/^call:/, '').slice(0, -1);
            best = { at, brace: at + s.length - 1, name };
          }
          break;
        }
        from = at + 1;
      }
    }
    return best;
  }

  /** How many characters at the end of the buffer could be the beginning of a call opener. */
  private partialTail(): number {
    const max = Math.min(this.buf.length, this.longest - 1);
    for (let n = max; n > 0; n--) {
      const tail = this.buf.slice(this.buf.length - n);
      if (isWord(this.buf[this.buf.length - n - 1]) && !tail.startsWith('<')) continue;
      if (this.starts.some((s) => s.startsWith(tail))) return n;
    }
    return 0;
  }
}
