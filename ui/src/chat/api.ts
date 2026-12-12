// 05.53: the delivered chat's client of the public channel (`/widget/v1`, hosts/delivery_widget.py). The chat page and
// the embeddable widget share it. A visitor token is kept for the tab only (sessionStorage) and is never shown.

export type Direction = 'ltr' | 'rtl' | 'auto';
export type ChatConfig = {
  public_key: string; title: string; language: string; direction: Direction;
  signed_identity: boolean; max_input_chars: number;
  /** 05.55: false when the client switched feedback off for this agent (the thumbs are hidden). */
  feedback: boolean;
  /** up to four starter questions the agent's owner chose, or `null` (the page then offers its own one). */
  starters?: string[] | null;
  /** present only when the agent takes visitors' documents (hosts/widget_uploads.py `files_config`): who may attach, the largest
   * file, how many go with one message, and the file types. Absent: the page offers no file button. */
  files?: ChatFiles | null;
};
export type ChatFiles = { who: 'signed_in' | 'anyone'; max_file_bytes: number; max_files: number; types: string[] };
/** a document this visitor attached to the conversation: the reference the next message names, and its file name. */
export type AttachedFile = { ref: string; name: string; conversationId: string };
/** why a file was not attached, in the page's own words (the host's sentences are English only). */
export type AttachRefusal = 'too_large' | 'refused' | 'sign_in' | 'busy' | 'failed';
/** The client's server signs these three (hosts/delivery_widget.py:sign_identity); the page only carries them. */
export type Identity = { userId: string; ts: number; hmac: string };
export type RunState = 'working' | 'waiting' | 'done' | 'failed';
export type Rating = 'up' | 'down';
/** P39: one source of an answer (hosts/run_citations.py): a title, and a link when it is a web page (`null` for a document). */
export type Source = { title: string; url: string | null };
/** a run that handed the visitor to a person (hosts/handoff_contacts.py `door_view`): whether someone took it, whether
 * the team can reach the visitor (`signed`: the client's signed identity; `given`: they left a contact), and the platform's own
 * sentence when nobody took it in time. */
export type HandoffView = { state: 'waiting' | 'taken' | 'closed' | 'not_picked_up'; contact: 'none' | 'given' | 'signed'; notice?: string };
/** `failure`: why a failed message failed, when the owner can fix it (the team's chat: the reason's code; a public chat: `unavailable`). */
export type RunView = { run_id: string; state: RunState; answer: string; citations?: Source[]; handoff?: HandoffView; failure?: string };
export type ContactResult = 'saved' | 'invalid' | 'identified' | 'gone';

/** A hand-off block as the page may use it: known values only, else none. */
export function readHandoff(value: unknown): HandoffView | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { state, contact, notice } = value as Record<string, unknown>;
  if (state !== 'waiting' && state !== 'taken' && state !== 'closed' && state !== 'not_picked_up') return undefined;
  if (contact !== 'none' && contact !== 'given' && contact !== 'signed') return undefined;
  return typeof notice === 'string' && notice !== '' ? { state, contact, notice } : { state, contact };
}
/** the closed set of progress steps the host sends (hosts/delivery_widget.py ACTIVITY_STEPS). The page reads nothing else of an
 * `activity` frame: not a name, not a text, whatever else a frame might carry.  adds three more frames, each read the same strict way. */
export const ACTIVITY_STEPS = ['search', 'read', 'web', 'work'] as const;
export type ActivityStep = typeof ACTIVITY_STEPS[number];
export type StreamItem =
  | { event: 'activity'; step: ActivityStep; state: 'started' | 'done' }
  | { event: 'refresh' }
  /** one piece of the pending answer's preview. */
  | { event: 'answer'; text: string }
  /** what the preview showed was the model's working note, not the answer: clear it. */
  | { event: 'retract' }
  /** a document the agent is looking in. */
  | { event: 'source'; title: string };

/** One frame of the stream as the page reads it: an `activity` with a known step and state, a `refresh`, an `answer` piece (its `text`
 * and nothing else), a `retract`, a `source` (its non-empty `title` and nothing else), or nothing. a `delta` frame (an older host) is
 * dropped like any other unknown frame. the preview is only a preview; the saved result is the truth. */
export function readFrame(block: string): StreamItem | null {
  const event = /^event: (.+)$/m.exec(block)?.[1];
  if (event === 'refresh') return { event: 'refresh' };
  if (event === 'retract') return { event: 'retract' };
  if (event !== 'activity' && event !== 'answer' && event !== 'source') return null;
  const data = /^data: (.+)$/m.exec(block)?.[1];
  if (!data) return null;
  try {
    const parsed = JSON.parse(data) as { step?: unknown; state?: unknown; text?: unknown; title?: unknown } | null;
    if (!parsed || typeof parsed !== 'object') return null;
    if (event === 'answer') return typeof parsed.text === 'string' ? { event: 'answer', text: parsed.text } : null;
    if (event === 'source') return typeof parsed.title === 'string' && parsed.title !== '' ? { event: 'source', title: parsed.title } : null;
    const step = ACTIVITY_STEPS.find(each => each === parsed.step);
    if (step && (parsed.state === 'started' || parsed.state === 'done')) return { event: 'activity', step, state: parsed.state };
  } catch { /* A damaged frame is not evidence; the saved result decides. */ }
  return null;
}

/** A new conversation's id: the host accepts 16 to 32 lowercase hex characters (hosts/delivery_widget.py `_CONVERSATION`). */
export function newConversationId(): string { return randomKey().slice(0, 24); }

export class ChatError extends Error {
  constructor(readonly kind: 'busy' | 'unavailable' | 'expired' | 'refused' | 'connection', message: string) { super(message); }
}

/** A request key needs no secrecy, only uniqueness; randomUUID exists in secure contexts only. */
export function randomKey(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

type Stored = { token: string; expires_at: number; conversation_id?: string };

/** the address of the chat page's own agent, from the page's path. At the agent's own `/chat` it is the page's host ('');
 * served by the platform at `/agents/<slug>/chat` (hosts/agent_gateway.py) it is `/agents/<slug>`, whose `widget/v1` is that agent's.
 * Any other path is the host's own. */
export function pageBase(pathname: string): string {
  const match = /^(\/agents\/[a-z0-9][a-z0-9-]{0,62})\/chat$/.exec(pathname);
  return match ? match[1] : '';
}

/** how a team chat reaches its agent. Studio's own page talks to `/api/workspaces/<id>/team-chat` with the person's Studio sign-in
 * (`send`, the Studio client's own fetch), so the visitor token travels in `tokenHeader` instead of `Authorization`. The agent knows
 * the person as a team member (`member`): their conversation goes on after a new session, as a signed visitor's does. */
export type ChatTransport = { send: (url: string, init?: RequestInit) => Promise<Response>; tokenHeader: string; member: boolean; scope?: string };
const PUBLIC_TRANSPORT: ChatTransport = { send: (url, init) => fetch(url, init), tokenHeader: 'Authorization', member: false };

export class ChatApi {
  private config_: Promise<ChatConfig> | null = null;
  private session_: Promise<Stored> | null = null;
  private configKey = '';
  private nextConversation: string | undefined;
  /**  (2): set when this tab's anonymous identity was replaced by a new one (see `session`), until the view takes it. */
  private lapsed = false;
  constructor(private readonly base: string, private readonly publicKey?: string, private readonly identity?: Identity,
    private readonly transport: ChatTransport = PUBLIC_TRANSPORT) {}

  /** A signed visitor or a team member keeps their subject across sessions, so their conversation goes on. */
  get known(): boolean { return Boolean(this.identity) || this.transport.member; }

  /** Whose chat this is: the signed user id the page carries, else `anon`. Everything this tab keeps (the visitor token,
   * the conversation, the transcript) is keyed by it, so a second person in the same tab never meets the first's. */
  get scope(): string { return this.identity ? `u:${this.identity.userId}` : this.transport.scope ? `m:${this.transport.scope}` : 'anon'; }  // `anon` is a legal user id: the prefix keeps them apart

  private url(path: string): string { return `${this.base}/widget/v1${path}`; }
  private storageKey(key: string): string { return `agentogami_chat:${this.base}:${key}:${this.scope}`; }

  /** Remove what an earlier identity of this tab left behind (token, conversation, transcript) for this widget key. */
  purgeStale(key: string): void {
    try {
      const mine = [this.storageKey(key), `agentogami_chat_log:${key}:${this.scope}`];
      const family = [`agentogami_chat:${this.base}:${key}:`, `agentogami_chat_log:${key}:`];
      const stale: string[] = [];
      for (let index = 0; index < sessionStorage.length; index++) {
        const name = sessionStorage.key(index);
        if (name && family.some(prefix => name.startsWith(prefix)) && !mine.includes(name)) stale.push(name);
      }
      for (const name of stale) sessionStorage.removeItem(name);
    } catch { /* No storage: nothing was kept. */ }
  }

  config(): Promise<ChatConfig> {
    this.config_ ??= this.transport.send(this.url('/config')).then(async response => {
      if (!response.ok) throw new ChatError('unavailable', 'config');
      const config = await response.json() as ChatConfig;
      this.configKey = config.public_key;
      return config;
    }).catch(reason => { this.config_ = null; throw reason instanceof ChatError ? reason : new ChatError('connection', 'config'); });
    return this.config_;
  }

  /** Item 11: whether the host answers at all. A site that is not allowed gets a reply the browser will not let it read (no CORS headers), so
   * a read that fails while this opaque probe goes through means "reachable, but this site is not allowed", not "the host is down". */
  async reachable(): Promise<boolean> {
    try { await fetch(this.url('/config'), { mode: 'no-cors' }); return true; } catch { return false; }
  }

  /** What this tab kept, live or not. */
  private readKept(key: string): Stored | null {
    try {
      const raw = sessionStorage.getItem(this.storageKey(key));
      const stored = raw ? JSON.parse(raw) as Stored : null;
      return stored && typeof stored.token === 'string' && typeof stored.expires_at === 'number' ? stored : null;
    } catch { return null; }
  }

  private readStored(key: string): Stored | null {
    const stored = this.readKept(key);
    return stored && stored.expires_at * 1000 > Date.now() + 30_000 ? stored : null;
  }

  /**  (2): whether this tab's anonymous identity has ended: it kept a token that is no longer live. The next call gets a new
   * visitor, a new subject on the host, for whom the conversation so far does not exist (the agent remembers none of it). A signed
   * visitor keeps their subject, so their conversation goes on. */
  identityEnded(): boolean {
    const key = this.publicKey ?? this.configKey;
    return !this.known && !!key && this.readKept(key) !== null && this.readStored(key) === null;
  }

  /**  (2): whether a new anonymous identity replaced this tab's earlier one since the last time this was asked. */
  takeLapsed(): boolean {
    const lapsed = this.lapsed;
    this.lapsed = false;
    return lapsed;
  }

  private writeStored(key: string, stored: Stored | null): void {
    try {
      if (stored) sessionStorage.setItem(this.storageKey(key), JSON.stringify(stored));
      else sessionStorage.removeItem(this.storageKey(key));
    } catch { /* The tab still works for this visit without storage. */ }
  }

  /** A live token: the one stored for this tab, else a new visitor session. */
  private async session(): Promise<Stored> {
    const key = this.publicKey ?? (await this.config()).public_key;
    this.purgeStale(key);
    const stored = this.readStored(key);
    if (stored) return stored;
    const earlier = this.readKept(key);
    this.session_ ??= (async () => {
      const body: Record<string, unknown> = { public_key: key };
      if (this.identity) Object.assign(body, { user_id: this.identity.userId, ts: this.identity.ts, hmac: this.identity.hmac });
      let response: Response;
      try {
        response = await this.transport.send(this.url('/session'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      } catch { throw new ChatError('connection', 'session'); }
      if (response.status === 403 || response.status === 401) throw new ChatError('refused', 'session');
      if (!response.ok) throw new ChatError('unavailable', 'session');
      const made = await response.json() as { token: string; expires_at: number };
      //  (2): an anonymous visitor's new token is a new subject, so the conversation ends with the old token: the next message
      // goes to a new conversation and the view is told (`takeLapsed`). A signed visitor's conversation goes on with the new token.
      const fresh: Stored = { token: made.token, expires_at: made.expires_at };
      if (earlier && !this.known) {
        this.lapsed = true;
        this.nextConversation = newConversationId();
      } else if (earlier?.conversation_id) fresh.conversation_id = earlier.conversation_id;
      this.writeStored(key, fresh);
      return fresh;
    })().finally(() => { this.session_ = null; });
    return this.session_;
  }

  private async authed(path: string, init: RequestInit = {}, retried = false): Promise<Response> {
    const stored = await this.session();
    const headers = new Headers(init.headers);
    headers.set(this.transport.tokenHeader, `Bearer ${stored.token}`);
    let response: Response;
    try { response = await this.transport.send(this.url(path), { ...init, headers }); }
    catch (reason) { if ((reason as Error)?.name === 'AbortError') throw reason; throw new ChatError('connection', path); }
    if (response.status === 401 && !retried) {
      // The token is kept as no longer live (not removed), so the new session knows this tab had an identity before.
      const key = this.publicKey ?? (await this.config()).public_key;
      const kept = this.readKept(key);
      this.writeStored(key, kept ? { ...kept, expires_at: 0 } : null);
      return this.authed(path, init, true);
    }
    return response;
  }

  /** #129: the conversation the next message goes to, made here when there is none yet. The view keeps it with the message before
   * sending, so a message sent again after a reload names the same conversation (with the same request key the host answers it with
   * the same run; without the conversation it would be another session's body under that key). */
  conversation(): string {
    const key = this.publicKey ?? this.configKey;
    const current = (key ? this.readStored(key)?.conversation_id : undefined) ?? this.nextConversation;
    if (current) return current;
    this.nextConversation = newConversationId();
    return this.nextConversation;
  }

  /** Send one message. `ended`: this tab's anonymous identity was replaced on the way, so the message went to a new
   * conversation, not to `conversationId`, and the agent knows nothing of the earlier one. */
  async send(input: string, requestKey: string, conversationId?: string, signal?: AbortSignal, attachmentRefs: string[] = []): Promise<{ runId: string; ended: boolean }> {
    const key = this.publicKey ?? (await this.config()).public_key;
    await this.session();   // a renewed identity is known before the body names a conversation
    const body: Record<string, unknown> = { input, request_key: requestKey };
    const conversation = (this.lapsed ? undefined : conversationId) ?? this.readStored(key)?.conversation_id ?? this.nextConversation;
    if (conversation) body.conversation_id = conversation;
    // the files belong to the conversation they were attached to: a message that goes to another one (a renewed identity) names none
    if (attachmentRefs.length > 0 && conversation === conversationId) body.attachment_refs = attachmentRefs;
    const response = await this.authed('/messages', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal });
    if (response.status === 409) throw new ChatError('busy', 'busy');
    if (response.status === 401) throw new ChatError('expired', 'expired');
    if (!response.ok) throw new ChatError('unavailable', String(response.status));
    const made = await response.json() as { run_id: string; conversation_id: string };
    const stored = this.readStored(key);
    if (stored) this.writeStored(key, { ...stored, conversation_id: made.conversation_id });
    this.nextConversation = made.conversation_id;
    return { runId: made.run_id, ended: this.takeLapsed() };
  }

  /** 05.55: rate one finished answer. `'saved'`, `'off'` (the client switched feedback off) or `'locked'` (already in review). */
  async feedback(runId: string, rating: Rating, comment?: string): Promise<'saved' | 'off' | 'locked'> {
    const body: Record<string, unknown> = { message_id: runId, rating };
    if (comment) body.comment = comment;
    const response = await this.authed('/feedback', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (response.status === 403) return 'off';
    if (response.status === 409) return 'locked';
    if (!response.ok) throw new ChatError('unavailable', String(response.status));
    return 'saved';
  }

  /** the visitor's own answer to "Did you get your answer?" under the newest answer. `'saved'`, `'off'` (feedback is
   * switched off) or `'refused'` (the host does not ask about this answer: an older one, or one handed to a person). */
  async checkIn(runId: string, answer: 'yes' | 'no'): Promise<'saved' | 'off' | 'refused'> {
    const response = await this.authed(`/runs/${encodeURIComponent(runId)}/checkin`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ answer }) });
    if (response.status === 201) return 'saved';
    if (response.status === 403) return 'off';
    if (response.status === 409 || response.status === 404) return 'refused';
    throw new ChatError('unavailable', String(response.status));
  }

  /** how the team can reach this visitor about their run's hand-off: one email address or phone number, and a name if given.
   * The host checks it; the model never sees it. */
  async leaveContact(runId: string, contact: string, name: string): Promise<ContactResult> {
    const value = contact.trim();
    const body: Record<string, unknown> = value.includes('@') ? { email: value } : { phone: value };
    if (name.trim()) body.name = name.trim();
    const response = await this.authed(`/runs/${encodeURIComponent(runId)}/contact`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (response.status === 201) return 'saved';
    if (response.status === 422) return 'invalid';
    if (response.status === 409) return 'identified';
    if (response.status === 404) return 'gone';
    throw new ChatError('unavailable', String(response.status));
  }

  async result(runId: string, signal?: AbortSignal): Promise<RunView> {
    const response = await this.authed(`/runs/${encodeURIComponent(runId)}`, { signal });
    if (!response.ok) throw new ChatError('unavailable', String(response.status));
    return await response.json() as RunView;
  }

  /** The progress steps, the answer preview, the documents looked in and the "read the saved result again" signals of one message, until the stream ends. */
  async *events(runId: string, signal: AbortSignal): AsyncGenerator<StreamItem> {
    const response = await this.authed(`/runs/${encodeURIComponent(runId)}/events`, { signal });
    if (!response.ok || !response.body) throw new ChatError('unavailable', String(response.status));
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buffer += value;
        let cut: number;
        while ((cut = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, cut);
          buffer = buffer.slice(cut + 2);
          const item = readFrame(block);
          if (item) yield item;
        }
      }
    } finally { await reader.cancel().catch(() => undefined); }
  }

  /** the visitor's Stop. Best effort: where the route is not open (a 404 behind a proxy) or the call fails, the page has still
   * stopped following, and says so quietly. Returns whether the host accepted it. */
  async cancel(runId: string): Promise<boolean> {
    try {
      const response = await this.authed(`/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST' });
      return response.status === 202;
    } catch { return false; }
  }

  /** Attach one document to the conversation the next message goes to. The host checks the file's type, size and content and keeps it
   * for this visitor and this conversation only. */
  async attach(file: File): Promise<AttachedFile | AttachRefusal> {
    await this.session();   // a renewed identity has its new conversation before the file names one
    const conversationId = this.conversation();
    const form = new FormData();
    form.append('file', file, file.name);
    let response: Response;
    try { response = await this.authed(`/conversations/${conversationId}/files`, { method: 'POST', body: form }); }
    catch { return 'failed'; }
    if (response.status === 413) return 'too_large';
    if (response.status === 422) return 'refused';
    if (response.status === 403) return 'sign_in';
    if (response.status === 429) return 'busy';
    if (response.status !== 201) return 'failed';
    const made = await response.json() as { file?: { ref?: unknown; name?: unknown } };
    const ref = made.file?.ref;
    const name = made.file?.name;
    return typeof ref === 'string' && /^[0-9a-f]{32}$/.test(ref) ? { ref, name: typeof name === 'string' ? name : file.name, conversationId } : 'failed';
  }

  /** The files of a conversation the visitor is leaving ("New conversation"): the host deletes them. Best effort; what is left is
   * deleted after the host's retention time anyway. */
  async forgetFiles(conversationId: string): Promise<void> {
    try { await this.authed(`/conversations/${conversationId}/files`, { method: 'DELETE' }); } catch { /* the retention sweep deletes them */ }
  }

  /** A new conversation: a new id, kept for this tab; nothing is asked of the host. The transcript is the view's to clear. */
  newConversation(): void {
    const id = newConversationId();
    this.nextConversation = id;
    const key = this.publicKey ?? this.configKey;
    const stored = key ? this.readStored(key) : null;
    if (key && stored) this.writeStored(key, { ...stored, conversation_id: id });
  }
}
