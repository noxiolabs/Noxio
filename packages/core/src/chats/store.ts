/**
 * @file store.ts
 * @description Chats kept on the hub (one JSON file per chat under <home>/chats),
 * so every device sees the same conversations and a slow answer still lands
 * when the page that asked for it is closed. Writes go to a temp file and are
 * renamed into place; while a reply streams, saves are batched (at most one a
 * second). Live changes go out as events for the chat page's event stream.
 */

import { EventEmitter } from 'events';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

export type ChatMsgStatus = 'streaming' | 'done' | 'error' | 'stopped';

export interface ChatMsg {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  at: number;
  /** Who wrote it: 'noxio' (the orchestrator), a model id like 'qwen3.5:35b@xwin', or 'claude'. */
  by?: string;
  status?: ChatMsgStatus;
  /** Tool activity while the orchestrator worked (one line each). */
  steps?: string[];
  /** Why the reply is waiting right now (PC waking, queued behind a job …). */
  waiting?: string;
  /** The job that produces this reply, while it runs on one. */
  job?: string;
  /** Set while that job needs the user's OK (e.g. switching the PC while it is in use). */
  approve?: string;
  /** On the orchestrator's message: the model it handed the conversation to. */
  handoff?: { to: string; reason?: string };
  /** While Claude (agent) waits for the user's OK to edit a file or run a command. */
  permission?: { id: string; title: string; detail: string; reason?: string };
  /** On a user message: attached images, as file names in the store's images folder. */
  images?: string[];
  /** On a reply: details it gave that weren't in anything read for it (chats/grounding.ts). */
  unverified?: string[];
  error?: string;
}

export interface Chat {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  /** Who answers the next message: 'noxio' or the model the chat was handed to. */
  responder: string;
  /** Auto mode: safe actions run without asking (chats/auto-approve.ts). */
  auto?: boolean;
  /** The Claude Code session behind this chat's Claude turns (agent mode). */
  claudeSession?: string;
  /** How many of the chat's messages that session has seen (later ones from other models are passed on). */
  claudeSeen?: number;
  messages: ChatMsg[];
}

export type ChatSummary = Omit<Chat, 'messages'> & { count: number };

/** A change for live followers: a full message, appended text, or chat-level fields. */
export type ChatEvent =
  | { type: 'msg'; msg: ChatMsg }
  | { type: 'delta'; id: string; content: string }
  | { type: 'chat'; title: string; responder: string; running: boolean; auto: boolean };

const ID = /^[a-z0-9]{6,32}$/;
/** Image file names the store keeps (the upload endpoint's naming, with an image extension). */
const IMAGE_NAME = /^[\w .()-]{1,160}\.(png|jpe?g|webp|gif)$/i;
const IMAGE_TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };

/** The MIME type for an image file name, or undefined when it isn't one the chat takes. */
export function imageType(name: string): string | undefined {
  if (!IMAGE_NAME.test(name)) return undefined;
  return IMAGE_TYPES[name.slice(name.lastIndexOf('.') + 1).toLowerCase()];
}
export const newChatId = (): string => Date.now().toString(36) + crypto.randomBytes(4).toString('hex');

export class ChatStore extends EventEmitter {
  private cache = new Map<string, Chat>();
  private pending = new Map<string, NodeJS.Timeout>();

  constructor(private dir: string) {
    super();
    this.setMaxListeners(0);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  private file(id: string): string {
    if (!ID.test(id)) throw new Error(`bad chat id '${id}'`);
    return path.join(this.dir, `${id}.json`);
  }

  get(id: string): Chat | undefined {
    if (!ID.test(id)) return undefined;
    const hit = this.cache.get(id);
    if (hit) return hit;
    try {
      const chat = JSON.parse(fs.readFileSync(this.file(id), 'utf8')) as Chat;
      this.cache.set(id, chat);
      return chat;
    } catch {
      return undefined;
    }
  }

  /** Newest first, without the messages. */
  list(): ChatSummary[] {
    const out: ChatSummary[] = [];
    for (const f of fs.readdirSync(this.dir)) {
      if (!f.endsWith('.json')) continue;
      const c = this.get(f.slice(0, -5));
      if (c) { const { messages, ...rest } = c; out.push({ ...rest, count: messages.length }); }
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  create(init: { title?: string; responder?: string; auto?: boolean } = {}): Chat {
    const now = Date.now();
    const chat: Chat = { id: newChatId(), title: init.title ?? '', createdAt: now, updatedAt: now, responder: init.responder ?? 'noxio', ...(init.auto ? { auto: true } : {}), messages: [] };
    this.cache.set(chat.id, chat);
    this.saveNow(chat.id);
    return chat;
  }

  /** Moves an uploaded image into <dir>/images (kept as long as its chat) and returns its name. */
  keepImage(src: string): string {
    const name = path.basename(src);
    if (!imageType(name)) throw new Error(`'${name}' is not an image the chat takes (png, jpg, webp, gif)`);
    const dir = path.join(this.dir, 'images');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const dest = path.join(dir, name);
    try { fs.renameSync(src, dest); } catch { fs.copyFileSync(src, dest); fs.unlinkSync(src); }
    return name;
  }

  /** Saves an image given as a data: URL (e.g. a browser screenshot) and returns its name. */
  saveImageData(dataUrl: string, base = 'image'): string | undefined {
    const m = dataUrl.match(/^data:image\/(png|jpeg|webp|gif);base64,(.+)$/);
    if (!m) return undefined;
    const name = `${Date.now().toString(36)}-${base.replace(/[^\w-]/g, '_').slice(0, 40)}.${m[1] === 'jpeg' ? 'jpg' : m[1]}`;
    const dir = path.join(this.dir, 'images');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, name), Buffer.from(m[2], 'base64'), { mode: 0o600 });
    return name;
  }

  /** Full path of a kept image, or undefined when the name isn't one. */
  imagePath(name: string): string | undefined {
    if (!imageType(name)) return undefined;
    const p = path.join(this.dir, 'images', name);
    return fs.existsSync(p) ? p : undefined;
  }

  /** A kept image as a data: URL for a model, or undefined when it's gone. */
  imageDataUrl(name: string): string | undefined {
    const p = this.imagePath(name);
    if (!p) return undefined;
    try { return `data:${imageType(name)};base64,${fs.readFileSync(p).toString('base64')}`; } catch { return undefined; }
  }

  delete(id: string): boolean {
    const t = this.pending.get(id);
    if (t) { clearTimeout(t); this.pending.delete(id); }
    for (const m of this.get(id)?.messages ?? []) {
      for (const n of m.images ?? []) { const p = this.imagePath(n); if (p) try { fs.unlinkSync(p); } catch { /* gone already */ } }
    }
    this.cache.delete(id);
    try { fs.unlinkSync(this.file(id)); return true; } catch { return false; }
  }

  /** Changes chat-level fields and tells followers. */
  setChat(id: string, fields: Partial<Pick<Chat, 'title' | 'responder' | 'claudeSession' | 'claudeSeen' | 'auto'>>, running = false): Chat {
    const chat = this.must(id);
    Object.assign(chat, fields);
    chat.updatedAt = Date.now();
    this.saveNow(id);
    this.emit(id, { type: 'chat', title: chat.title, responder: chat.responder, running, auto: !!chat.auto } satisfies ChatEvent);
    return chat;
  }

  /** Adds a message and tells followers. */
  add(id: string, msg: Omit<ChatMsg, 'id' | 'at'>): ChatMsg {
    const chat = this.must(id);
    const full: ChatMsg = { id: crypto.randomBytes(5).toString('hex'), at: Date.now(), ...msg };
    chat.messages.push(full);
    chat.updatedAt = full.at;
    this.saveNow(id);
    this.emit(id, { type: 'msg', msg: full } satisfies ChatEvent);
    return full;
  }

  /** Changes a message's fields (not its text) and tells followers. */
  patch(id: string, msg: ChatMsg, fields: Partial<ChatMsg>, now = false): void {
    Object.assign(msg, fields);
    for (const k of Object.keys(fields) as (keyof ChatMsg)[]) if (fields[k] === undefined) delete msg[k];
    this.touch(id, now);
    this.emit(id, { type: 'msg', msg } satisfies ChatEvent);
  }

  /** Appends streamed text to a message and tells followers. */
  append(id: string, msg: ChatMsg, text: string): void {
    if (!text) return;
    msg.content += text;
    this.touch(id);
    this.emit(id, { type: 'delta', id: msg.id, content: text } satisfies ChatEvent);
  }

  /** Writes everything still waiting for a batched save (on shutdown). */
  flush(): void {
    for (const id of [...this.pending.keys()]) this.saveNow(id);
  }

  private must(id: string): Chat {
    const c = this.get(id);
    if (!c) throw new Error(`no chat '${id}'`);
    return c;
  }

  private touch(id: string, now = false): void {
    const chat = this.must(id);
    chat.updatedAt = Date.now();
    if (now) { this.saveNow(id); return; }
    if (!this.pending.has(id)) this.pending.set(id, setTimeout(() => this.saveNow(id), 1000));
  }

  private saveNow(id: string): void {
    const t = this.pending.get(id);
    if (t) { clearTimeout(t); this.pending.delete(id); }
    const chat = this.cache.get(id);
    if (!chat) return;
    const file = this.file(id);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(chat), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }
}
