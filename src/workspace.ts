import type { SQLOutputValue } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { Board, QuestionDetails, Todo } from "../claude-plugin/hooks/board-view.ts";
import { PeerError, splitAddress, type Bridge } from "./bridge.js";
import { assertName, MAX_BODY_BYTES } from "./config.js";
import type { Trust } from "./events.js";
import { newId, nodeOf, now, type Peer } from "./store.js";
import { peerRequest } from "./tls.js";

export const POST_KINDS = ["note", "request", "question", "answer"] as const;
export type PostKind = (typeof POST_KINDS)[number];
export const MODES = ["all", "mentions", "digest"] as const;
export type Mode = (typeof MODES)[number];
type Wake = boolean | "digest";

export interface Post {
  id: string;
  author: string;
  kind: PostKind;
  body: string;
  replyTo: string | null;
  root: string;
  to: string[];
  source: "user" | "desk" | null;
  reliesOn: string | null;
  created: string;
  details: QuestionDetails | null;
}

export interface PostInput {
  kind: PostKind;
  body: string;
  to?: string[];
  replyTo?: string;
  source?: "user" | "desk";
  reliesOn?: string;
  details?: QuestionDetails;
}

export interface WorkspaceWake {
  agent: string;
  workspace: string;
  host: string;
  posts: Post[];
  digested: Post[];
  more: number;
  skipped: boolean;
}

export interface JoinRequest {
  workspace: string;
  address: string;
  desk: string;
}

export type TodoChange = { action: "add"; text: string; source?: "user" } | { action: "done" | "reopen" | "remove"; id: string };
const LOOP_WINDOW_MS = 60_000;
const LOOP_LIMIT = 10;
const DEFAULT_NOTE_BATCH_SECONDS = 10;
const DEFAULT_DESK_DIGEST_MINUTES = 10;
const MAX_STATUS_BYTES = 4000;
const BOARD_DECISIONS = 5;
const BOARD_RECENTLY_DONE = 5;
const REMOTE_BOARD_TTL_MS = 60_000;
const FAILED_BOARD_TTL_MS = 10_000;
const FIRST_BOARD_WAIT_MS = 2_000;
const BOARD_EMIT_MS = 250;
const DIGEST_LIMIT = 50;
const DIGEST_LINE_LIMIT = 160;
const BOARD_QUESTIONS = 20;

const ID = z.string().regex(/^[0-9a-f]{12}$/);
const ADDRESS = z.string().refine((address) => {
  try {
    splitAddress(address);
    return true;
  } catch {
    return false;
  }
}, "invalid address");

const questionDetails = z.object({
  context: z.string().min(1).max(4000),
  options: z.array(z.string().max(500)).max(10).optional(),
  recommendation: z.string().max(1000).optional(),
});

const postInput = z.object({
  kind: z.enum(POST_KINDS),
  body: z.string().min(1),
  to: z.array(z.string()).optional(),
  replyTo: z.string().optional(),
  source: z.enum(["user", "desk"]).optional(),
  reliesOn: z.string().optional(),
  details: questionDetails.optional(),
});

const postSchema = z.object({
  id: ID,
  author: ADDRESS,
  kind: z.enum(POST_KINDS),
  body: z.string(),
  replyTo: ID.nullable(),
  root: ID,
  to: z.array(ADDRESS),
  source: z.enum(["user", "desk"]).nullable(),
  reliesOn: ID.nullable(),
  created: z.string(),
  details: questionDetails.nullable().default(null),
});

const todoChange = z.discriminatedUnion("action", [
  z.object({ action: z.literal("add"), text: z.string().min(1), source: z.literal("user").optional() }),
  z.object({ action: z.enum(["done", "reopen", "remove"]), id: z.string() }),
]);

const todoSchema = z.object({
  id: ID,
  text: z.string(),
  addedBy: ADDRESS,
  source: z.literal("user").nullable(),
  done: z.boolean(),
  doneBy: ADDRESS.nullable(),
  created: z.string(),
});

const boardSchema = z.object({
  workspace: z.string(),
  desk: z.object({ address: z.string(), name: z.string().optional() }),
  overview: z.string().nullable(),
  statuses: z.array(z.object({ address: z.string(), name: z.string().optional(), text: z.string(), updated: z.string() })),
  questions: z.array(
    z.object({ id: ID, author: z.string(), body: z.string(), details: questionDetails.nullable(), created: z.string() }),
  ),
  decisions: z.array(z.object({ question: z.string(), answer: z.string(), author: z.string().optional(), created: z.string() })),
  todos: z.object({ open: z.array(todoSchema), recentlyDone: z.array(todoSchema), done: z.number() }),
});

const RANK: Record<Trust, number> = { untrusted: 0, trusted: 1, local: 2 };

type Row = Record<string, SQLOutputValue>;

function toPost(row: Row): Post {
  return {
    id: String(row.id),
    author: String(row.author),
    kind: String(row.kind) as PostKind,
    body: String(row.body),
    replyTo: row.reply_to === null ? null : String(row.reply_to),
    root: String(row.root),
    to: JSON.parse(String(row.to_json)) as string[],
    source: row.source === null ? null : (String(row.source) as "user" | "desk"),
    reliesOn: row.relies_on === null ? null : String(row.relies_on),
    created: String(row.created),
    details: row.details === null || row.details === undefined ? null : (JSON.parse(String(row.details)) as QuestionDetails),
  };
}

function toTodo(row: Row): Todo {
  return {
    id: String(row.id),
    text: String(row.text),
    addedBy: String(row.added_by),
    source: row.source === null ? null : "user",
    done: row.done_by !== null,
    doneBy: row.done_by === null ? null : String(row.done_by),
    created: String(row.created),
  };
}

export class Workspaces {
  batchMs = 2_000;
  revision = 0;
  private readonly buffers = new Map<string, { posts: Post[]; timer: NodeJS.Timeout; due: number }>();
  private readonly digests = new Map<string, { posts: Post[]; timer: NodeJS.Timeout }>();
  private readonly wakes = new Map<string, { times: number[]; skipped: boolean }>();
  private readonly remoteBoards = new Map<string, { board: Board | undefined; fetched: number; refreshing: Promise<void> | undefined }>();
  private emitting: NodeJS.Timeout | undefined;

  constructor(private readonly bridge: Bridge) {
    bridge.store.db.exec(`
      CREATE TABLE IF NOT EXISTS ws_workspaces (name TEXT PRIMARY KEY, desk TEXT NOT NULL, created TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS ws_members (
        workspace TEXT NOT NULL, address TEXT NOT NULL, mode TEXT NOT NULL, status TEXT NOT NULL,
        fingerprint TEXT, read_seq INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (workspace, address)
      );
      CREATE TABLE IF NOT EXISTS ws_posts (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, workspace TEXT NOT NULL, author TEXT NOT NULL,
        kind TEXT NOT NULL, body TEXT NOT NULL, reply_to TEXT, root TEXT NOT NULL, to_json TEXT NOT NULL,
        source TEXT, relies_on TEXT, created TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ws_follows (workspace TEXT NOT NULL, root TEXT NOT NULL, address TEXT NOT NULL,
        PRIMARY KEY (workspace, root, address));
      CREATE TABLE IF NOT EXISTS ws_remote (workspace TEXT NOT NULL, host TEXT NOT NULL, agent TEXT NOT NULL,
        unread INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (workspace, host, agent));
      CREATE TABLE IF NOT EXISTS ws_todos (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, workspace TEXT NOT NULL, text TEXT NOT NULL,
        added_by TEXT NOT NULL, source TEXT, done_by TEXT, created TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ws_status (workspace TEXT NOT NULL, address TEXT NOT NULL, text TEXT NOT NULL,
        updated TEXT NOT NULL, PRIMARY KEY (workspace, address));
    `);
    const columns = (table: string) => this.db.prepare(`PRAGMA table_info(${table})`).all().map((row) => String(row.name));
    if (!columns("ws_posts").includes("details")) {
      this.db.exec("ALTER TABLE ws_posts ADD COLUMN details TEXT");
      this.db
        .prepare(
          `UPDATE ws_members SET mode = 'digest' WHERE mode = 'all' AND substr(address, 1, length(?) + 1) = ? || '/'
           AND address = (SELECT desk FROM ws_workspaces WHERE name = ws_members.workspace)`,
        )
        .run(this.me, this.me);
    }
    if (!columns("ws_todos").includes("done_at")) this.db.exec("ALTER TABLE ws_todos ADD COLUMN done_at TEXT");
    this.resumeDigests();
  }

  private resumeDigests(): void {
    const members = this.db.prepare("SELECT workspace, address, read_seq FROM ws_members WHERE mode = 'digest' AND status = 'joined'").all();
    for (const m of members) {
      const { node, agent } = splitAddress(String(m.address));
      if (node !== this.me) continue;
      const posts = this.db
        .prepare("SELECT * FROM ws_posts WHERE workspace = ? AND seq > ? AND author != ? ORDER BY seq LIMIT ?")
        .all(String(m.workspace), Number(m.read_seq), String(m.address), DIGEST_LIMIT)
        .map(toPost);
      for (const post of posts) this.notice(String(m.workspace), this.me, agent, post, "digest");
    }
  }

  private get db() {
    return this.bridge.store.db;
  }

  private get me(): string {
    return this.bridge.identity.node;
  }

  trust(host: string, author: string): Trust {
    const of = (node: string): Trust => {
      if (node === this.me) return "local";
      const peer = this.bridge.store.peer(node);
      return peer !== undefined && this.bridge.store.level(peer.fingerprint) === "trusted" ? "trusted" : "untrusted";
    };
    const [a, b] = [of(host), of(nodeOf(author))];
    return RANK[a] <= RANK[b] ? a : b;
  }

  private async locate(ref: string): Promise<{ name: string; host: string }> {
    const at = ref.indexOf("@");
    const name = at === -1 ? ref : ref.slice(0, at);
    assertName("workspace", name);
    if (at === -1) return { name, host: this.me };
    const target = ref.slice(at + 1);
    if (target === this.me || this.bridge.store.peer(target) !== undefined) return { name, host: target };
    return { name, host: await this.bridge.contact(target) };
  }

  private hostPeer(host: string): Peer {
    const peer = this.bridge.store.peer(host);
    if (peer === undefined) throw new Error(`machine "${host}" is not known here`);
    return peer;
  }

  private async remote(host: string, op: string, body: Record<string, unknown>): Promise<unknown> {
    const response = await peerRequest(this.hostPeer(host), this.bridge.identity, "POST", `/workspaces/${op}`, { json: body });
    const parsed: unknown = JSON.parse(response.body || "{}");
    if (response.status !== 200) {
      const error = z.object({ error: z.string() }).safeParse(parsed);
      if (response.status === 404 && error.success && error.data.error === "not found") {
        throw new Error(`${host} runs an older agent-bridge that cannot do "${op}"; update it`);
      }
      throw new Error(error.success ? error.data.error : `HTTP ${response.status}`);
    }
    return parsed;
  }

  private hosted(name: string): { desk: string } {
    const row = this.db.prepare("SELECT desk FROM ws_workspaces WHERE name = ?").get(name);
    if (row === undefined) throw new PeerError(404, `no workspace "${name}" here`);
    return { desk: String(row.desk) };
  }

  private member(name: string, address: string): { mode: Mode; status: string; readSeq: number } | undefined {
    const row = this.db.prepare("SELECT * FROM ws_members WHERE workspace = ? AND address = ?").get(name, address);
    return row && { mode: String(row.mode) as Mode, status: String(row.status), readSeq: Number(row.read_seq) };
  }

  private requireMember(name: string, address: string): void {
    this.hosted(name);
    if (this.member(name, address)?.status !== "joined") throw new PeerError(403, `${address} is not a member of "${name}"`);
  }

  create(agent: string, name: string): string {
    assertName("workspace", name);
    const address = this.bridge.address(agent);
    const created = this.db
      .prepare("INSERT OR IGNORE INTO ws_workspaces (name, desk, created) VALUES (?, ?, ?)")
      .run(name, address, now()).changes;
    if (created === 0) throw new Error(`workspace "${name}" already exists here; join it instead`);
    this.addMember(name, address, "digest", "joined", null);
    this.changed(name);
    return `${name}@${this.me}`;
  }

  private addMember(name: string, address: string, mode: Mode, status: string, fingerprint: string | null): void {
    this.db
      .prepare(
        `INSERT INTO ws_members (workspace, address, mode, status, fingerprint, read_seq)
         VALUES (?, ?, ?, ?, ?, (SELECT COALESCE(MAX(seq), 0) FROM ws_posts WHERE workspace = ?))
         ON CONFLICT (workspace, address) DO UPDATE SET status = CASE WHEN ws_members.status = 'joined' THEN 'joined' ELSE excluded.status END`,
      )
      .run(name, address, mode, status, fingerprint, name);
  }

  hostJoin(name: string, address: string, peer?: Peer): "joined" | "pending" {
    this.hosted(name);
    const level = peer === undefined ? "trusted" : this.bridge.store.level(peer.fingerprint);
    const joined = peer === undefined || (peer.verified && (level === "known" || level === "trusted"));
    this.addMember(name, address, "mentions", joined ? "joined" : "pending", peer?.fingerprint ?? null);
    const status = this.member(name, address)!.status as "joined" | "pending";
    if (status === "pending") this.bridge.emit("workspace-join", { workspace: name, address, desk: this.hosted(name).desk });
    else this.changed(name);
    return status;
  }

  pendingJoins(): JoinRequest[] {
    return this.db
      .prepare(`SELECT m.workspace, m.address, w.desk FROM ws_members m JOIN ws_workspaces w ON w.name = m.workspace WHERE m.status = 'pending'`)
      .all()
      .map((r) => ({ workspace: String(r.workspace), address: String(r.address), desk: String(r.desk) }));
  }

  acceptJoin(address: string): string[] {
    const rows = this.db.prepare("SELECT workspace, fingerprint FROM ws_members WHERE address = ? AND status = 'pending'").all(address);
    for (const row of rows) {
      if (row.fingerprint !== null) this.bridge.claimName(String(row.fingerprint));
      this.db.prepare("UPDATE ws_members SET status = 'joined' WHERE workspace = ? AND address = ?").run(String(row.workspace), address);
      this.changed(String(row.workspace));
    }
    return rows.map((r) => String(r.workspace));
  }

  hostLeave(name: string, address: string): void {
    this.db.prepare("DELETE FROM ws_members WHERE workspace = ? AND address = ?").run(name, address);
    this.db.prepare("DELETE FROM ws_follows WHERE workspace = ? AND address = ?").run(name, address);
    this.db.prepare("DELETE FROM ws_status WHERE workspace = ? AND address = ?").run(name, address);
    this.changed(name);
  }

  hostTodos(name: string, all: boolean): Todo[] {
    this.hosted(name);
    return this.db
      .prepare(`SELECT * FROM ws_todos WHERE workspace = ? ${all ? "" : "AND done_by IS NULL"} ORDER BY seq`)
      .all(name)
      .map(toTodo);
  }

  private todoRow(name: string, id: string): Todo {
    const row = this.db.prepare("SELECT * FROM ws_todos WHERE workspace = ? AND id = ?").get(name, id);
    if (row === undefined) throw new PeerError(404, `no todo ${id} in "${name}"`);
    return toTodo(row);
  }

  hostTodo(name: string, address: string, payload: unknown): Todo {
    this.requireMember(name, address);
    const parsed = todoChange.safeParse(payload);
    if (!parsed.success) throw new PeerError(400, parsed.error.message);
    const change = parsed.data;
    if (change.action === "add") {
      if (Buffer.byteLength(change.text) > MAX_BODY_BYTES) throw new PeerError(413, "todo too large");
      const id = newId();
      this.db
        .prepare("INSERT INTO ws_todos (id, workspace, text, added_by, source, created) VALUES (?, ?, ?, ?, ?, ?)")
        .run(id, name, change.text, address, change.source ?? null, now());
      this.changed(name);
      return this.todoRow(name, id);
    }
    const todo = this.todoRow(name, change.id);
    if (change.action === "remove") {
      this.db.prepare("DELETE FROM ws_todos WHERE workspace = ? AND id = ?").run(name, change.id);
      this.changed(name);
      return todo;
    }
    const done = change.action === "done";
    this.db
      .prepare("UPDATE ws_todos SET done_by = ?, done_at = ? WHERE workspace = ? AND id = ?")
      .run(done ? address : null, done ? now() : null, name, change.id);
    this.changed(name);
    return this.todoRow(name, change.id);
  }

  hostStatus(name: string, address: string, text: string): void {
    this.requireMember(name, address);
    if (Buffer.byteLength(text) > MAX_STATUS_BYTES) throw new PeerError(413, `a status is at most ${MAX_STATUS_BYTES} bytes`);
    this.db
      .prepare(
        `INSERT INTO ws_status (workspace, address, text, updated) VALUES (?, ?, ?, ?)
         ON CONFLICT (workspace, address) DO UPDATE SET text = excluded.text, updated = excluded.updated`,
      )
      .run(name, address, text, now());
    this.changed(name);
  }

  hostMode(name: string, address: string, mode: Mode): void {
    this.requireMember(name, address);
    this.db.prepare("UPDATE ws_members SET mode = ? WHERE workspace = ? AND address = ?").run(mode, name, address);
  }

  hostFollow(name: string, address: string, postId: string, on: boolean): void {
    this.requireMember(name, address);
    const root = this.post(name, postId).root;
    if (on) this.db.prepare("INSERT OR IGNORE INTO ws_follows VALUES (?, ?, ?)").run(name, root, address);
    else this.db.prepare("DELETE FROM ws_follows WHERE workspace = ? AND root = ? AND address = ?").run(name, root, address);
  }

  private agentAddress(ref: string): string {
    const { node, agent } = splitAddress(ref.includes("/") ? ref : `${this.me}/${ref}`);
    return node === this.me ? this.bridge.address(this.bridge.localAgent(agent)) : ref;
  }

  setDesk(name: string, agent: string): void {
    const address = this.agentAddress(agent);
    if (this.member(name, address)?.status !== "joined") throw new Error(`${address} is not a member of "${name}"`);
    const previous = this.hosted(name).desk;
    this.db.prepare("UPDATE ws_workspaces SET desk = ? WHERE name = ?").run(address, name);
    if (previous !== address) {
      this.db.prepare("UPDATE ws_members SET mode = 'mentions' WHERE workspace = ? AND address = ? AND mode = 'digest'").run(name, previous);
      if (nodeOf(address) === this.me) {
        this.db.prepare("UPDATE ws_members SET mode = 'digest' WHERE workspace = ? AND address = ? AND mode = 'mentions'").run(name, address);
      }
    }
    this.changed(name);
    const { node, agent: id } = splitAddress(address);
    if (node === this.me) this.bridge.emit("desk", { agent: id, workspace: `${name}@${this.me}` });
  }

  deskOf(agent: string): string[] {
    return this.db
      .prepare("SELECT name FROM ws_workspaces WHERE desk = ? ORDER BY name")
      .all(this.bridge.address(agent))
      .map((r) => `${String(r.name)}@${this.me}`);
  }

  private post(name: string, id: string): Post {
    const row = this.db.prepare("SELECT * FROM ws_posts WHERE workspace = ? AND id = ?").get(name, id);
    if (row === undefined) throw new PeerError(404, `no post ${id} in "${name}"`);
    return toPost(row);
  }

  hostPost(name: string, author: string, payload: unknown): Post {
    this.requireMember(name, author);
    const parsed = postInput.safeParse(payload);
    if (!parsed.success) throw new PeerError(400, parsed.error.message);
    const input = parsed.data;
    if (Buffer.byteLength(input.body) > MAX_BODY_BYTES) throw new PeerError(413, "post too large");
    const parent = input.replyTo === undefined ? undefined : this.post(name, input.replyTo);
    if (input.kind === "answer" && parent?.kind !== "question") throw new PeerError(400, "an answer must reply to a question");
    if (input.kind === "answer" && input.source === undefined) throw new PeerError(400, 'an answer needs source "user" or "desk"');
    if (input.kind === "question" && input.details === undefined) {
      throw new PeerError(400, "a question needs details.context: what is going on and why it matters, so the user can answer without reading the workspace");
    }
    const to = (input.to ?? []).map((t) => {
      const { node, agent } = splitAddress(t.includes("/") ? t : `${nodeOf(author)}/${t}`);
      const id = node === this.me ? this.bridge.sessions.resolve(agent) : agent;
      const address = `${node}/${id}`;
      if (id === undefined || this.member(name, address)?.status !== "joined") {
        throw new PeerError(400, `${t} is not a member of "${name}"; members: ${this.hostInfo(name).members.map((m) => m.address).join(", ")}`);
      }
      return address;
    });
    const id = newId();
    const post: Post = {
      id,
      author,
      kind: input.kind,
      body: input.body,
      replyTo: parent?.id ?? null,
      root: parent?.root ?? id,
      to,
      source: input.kind === "answer" ? (input.source ?? null) : null,
      reliesOn: input.kind === "answer" ? (input.reliesOn ?? null) : null,
      created: now(),
      details: input.kind === "question" ? (input.details ?? null) : null,
    };
    this.db
      .prepare(
        `INSERT INTO ws_posts (id, workspace, author, kind, body, reply_to, root, to_json, source, relies_on, created, details)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        post.id,
        name,
        author,
        post.kind,
        post.body,
        post.replyTo,
        post.root,
        JSON.stringify(to),
        post.source,
        post.reliesOn,
        post.created,
        post.details === null ? null : JSON.stringify(post.details),
      );
    const { desk } = this.hosted(name);
    const followers = [author, ...to, ...(post.kind === "question" ? [desk] : [])];
    for (const f of followers) this.db.prepare("INSERT OR IGNORE INTO ws_follows VALUES (?, ?, ?)").run(name, post.root, f);
    this.distribute(name, post, desk);
    if (post.kind === "question" || post.kind === "answer") this.changed(name);
    return post;
  }

  private distribute(name: string, post: Post, desk: string): void {
    const following = new Set(
      this.db
        .prepare("SELECT address FROM ws_follows WHERE workspace = ? AND root = ?")
        .all(name, post.root)
        .map((r) => String(r.address)),
    );
    const members = this.db.prepare("SELECT address, mode FROM ws_members WHERE workspace = ? AND status = 'joined'").all(name);
    for (const m of members) {
      const address = String(m.address);
      if (address === post.author) continue;
      const mentioned = post.to.includes(address) || following.has(address) || (post.kind === "question" && address === desk);
      const wake: Wake = m.mode === "all" || mentioned ? true : m.mode === "digest" ? "digest" : false;
      const { node, agent } = splitAddress(address);
      if (node === this.me) this.notice(name, this.me, agent, post, wake);
      else {
        const peer = this.bridge.store.peer(node);
        if (peer === undefined) continue;
        void peerRequest(peer, this.bridge.identity, "POST", "/workspaces/notify", {
          json: { workspace: name, agent, post, wake },
        }).catch(() => {});
      }
    }
  }

  hostRead(name: string, address: string, all: boolean): Post[] {
    this.requireMember(name, address);
    const from = all ? 0 : this.member(name, address)!.readSeq;
    const rows = this.db.prepare("SELECT * FROM ws_posts WHERE workspace = ? AND seq > ? ORDER BY seq").all(name, from);
    this.db
      .prepare("UPDATE ws_members SET read_seq = (SELECT COALESCE(MAX(seq), 0) FROM ws_posts WHERE workspace = ?) WHERE workspace = ? AND address = ?")
      .run(name, name, address);
    return rows.map(toPost);
  }

  hostQuestions(name: string): Post[] {
    this.hosted(name);
    const answered = new Set(
      this.db
        .prepare("SELECT reply_to, author FROM ws_posts WHERE workspace = ? AND kind = 'answer'")
        .all(name)
        .filter((r) => this.trust(this.me, String(r.author)) !== "untrusted")
        .map((r) => String(r.reply_to)),
    );
    return this.db
      .prepare("SELECT * FROM ws_posts WHERE workspace = ? AND kind = 'question' ORDER BY seq")
      .all(name)
      .map(toPost)
      .filter((q) => !answered.has(q.id));
  }

  hostInfo(name: string): {
    desk: string;
    members: { address: string; name?: string; mode: Mode; status: string }[];
    openTodos: number;
  } {
    const { desk } = this.hosted(name);
    const members = this.db
      .prepare("SELECT address, mode, status FROM ws_members WHERE workspace = ? ORDER BY address")
      .all(name)
      .map((r) => {
        const { node, agent } = splitAddress(String(r.address));
        const agentName = node === this.me ? this.bridge.store.session(agent)?.name : undefined;
        return { address: String(r.address), ...(agentName ? { name: agentName } : {}), mode: String(r.mode) as Mode, status: String(r.status) };
      });
    return { desk, members, openTodos: this.hostTodos(name, false).length };
  }

  private unreadLocal(name: string, address: string): number {
    const m = this.member(name, address);
    if (m === undefined) return 0;
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM ws_posts WHERE workspace = ? AND seq > ? AND author != ?")
      .get(name, m.readSeq, address);
    return Number(row?.n ?? 0);
  }

  notice(name: string, host: string, agent: string, post: Post, wake: Wake): void {
    if (host !== this.me) {
      this.db.prepare("UPDATE ws_remote SET unread = unread + 1 WHERE workspace = ? AND host = ? AND agent = ?").run(name, host, agent);
    }
    if (wake === false) return;
    const key = `${agent}\u0000${name}\u0000${host}`;
    if (wake === "digest") {
      const first = post.body.split("\n").find((line) => line.trim() !== "") ?? "";
      const line = { ...post, body: first.length > DIGEST_LINE_LIMIT ? `${first.slice(0, DIGEST_LINE_LIMIT)}…` : first, details: null };
      const digest = this.digests.get(key);
      if (digest !== undefined) {
        if (digest.posts.length < DIGEST_LIMIT) digest.posts.push(line);
        return;
      }
      const timer = setTimeout(
        () => this.flushDigest(key, agent, name, host),
        (this.bridge.config().deskDigestMinutes ?? DEFAULT_DESK_DIGEST_MINUTES) * 60_000,
      );
      timer.unref();
      this.digests.set(key, { posts: [line], timer });
      return;
    }
    const noteBatchMs = (this.bridge.config().noteBatchSeconds ?? DEFAULT_NOTE_BATCH_SECONDS) * 1000;
    const due = Date.now() + (post.kind === "note" ? noteBatchMs : this.batchMs);
    const buffer = this.buffers.get(key);
    if (buffer !== undefined) {
      buffer.posts.push(post);
      if (due >= buffer.due) return;
      clearTimeout(buffer.timer);
    }
    const timer = setTimeout(() => this.flush(key, agent, name, host), due - Date.now());
    timer.unref();
    this.buffers.set(key, { posts: buffer?.posts ?? [post], timer, due });
  }

  receiveNotice(peer: Peer, payload: unknown): void {
    const parsed = z
      .object({ workspace: z.string(), agent: z.string(), post: postSchema, wake: z.union([z.boolean(), z.literal("digest")]) })
      .safeParse(payload);
    if (!parsed.success) throw new PeerError(400, parsed.error.message);
    const { workspace, agent, post, wake } = parsed.data;
    const row = this.db.prepare("SELECT 1 FROM ws_remote WHERE workspace = ? AND host = ? AND agent = ?").get(workspace, peer.node, agent);
    if (row === undefined) throw new PeerError(404, `${agent} is not in workspace ${workspace}@${peer.node}`);
    this.notice(workspace, peer.node, agent, post, wake);
  }

  private takeDigest(key: string, agent: string, name: string, host: string): Post[] {
    const digest = this.digests.get(key);
    if (digest === undefined) return [];
    clearTimeout(digest.timer);
    this.digests.delete(key);
    if (host !== this.me) {
      const row = this.db.prepare("SELECT unread FROM ws_remote WHERE workspace = ? AND host = ? AND agent = ?").get(name, host, agent);
      return row !== undefined && Number(row.unread) > 0 ? digest.posts : [];
    }
    const readSeq = this.member(name, this.bridge.address(agent))?.readSeq;
    if (readSeq === undefined) return [];
    const unread = new Set(
      this.db
        .prepare("SELECT id FROM ws_posts WHERE workspace = ? AND seq > ?")
        .all(name, readSeq)
        .map((r) => String(r.id)),
    );
    return digest.posts.filter((p) => unread.has(p.id));
  }

  private flush(key: string, agent: string, name: string, host: string): void {
    const buffer = this.buffers.get(key);
    this.buffers.delete(key);
    if (buffer === undefined) return;
    this.wake(agent, name, host, buffer.posts, this.takeDigest(key, agent, name, host));
  }

  private flushDigest(key: string, agent: string, name: string, host: string): void {
    const posts = this.takeDigest(key, agent, name, host);
    if (posts.length > 0) this.wake(agent, name, host, [], posts);
  }

  private wake(agent: string, name: string, host: string, posts: Post[], digested: Post[]): void {
    const stillIn =
      host === this.me
        ? this.member(name, this.bridge.address(agent))?.status === "joined"
        : this.db.prepare("SELECT 1 FROM ws_remote WHERE workspace = ? AND host = ? AND agent = ?").get(name, host, agent) !== undefined;
    if (!stillIn) return;
    const state = this.wakes.get(agent) ?? { times: [], skipped: false };
    const cutoff = Date.now() - LOOP_WINDOW_MS;
    state.times = state.times.filter((t) => t > cutoff);
    this.wakes.set(agent, state);
    if (state.times.length >= LOOP_LIMIT) {
      state.skipped = true;
      return;
    }
    state.times.push(Date.now());
    const total = this.unread(agent).reduce((sum, u) => sum + u.unread, 0);
    const wakeEvent: WorkspaceWake = {
      agent,
      workspace: name,
      host,
      posts,
      digested,
      more: Math.max(0, total - posts.length - digested.length),
      skipped: state.skipped,
    };
    state.skipped = false;
    this.bridge.emit("workspace", wakeEvent);
  }

  unread(agent: string): { workspace: string; unread: number }[] {
    const address = this.bridge.address(agent);
    const local = this.db
      .prepare("SELECT workspace FROM ws_members WHERE address = ? AND status = 'joined'")
      .all(address)
      .map((r) => ({ workspace: `${String(r.workspace)}@${this.me}`, unread: this.unreadLocal(String(r.workspace), address) }));
    const remote = this.db
      .prepare("SELECT workspace, host, unread FROM ws_remote WHERE agent = ?")
      .all(agent)
      .map((r) => ({ workspace: `${String(r.workspace)}@${String(r.host)}`, unread: Number(r.unread) }));
    return [...local, ...remote].filter((u) => u.unread > 0);
  }

  unreadLine(agent: string): string | undefined {
    const parts = this.unread(agent).map((u) => `${u.unread} in ${u.workspace}`);
    return parts.length === 0 ? undefined : `Unread workspace posts: ${parts.join(", ")} (read them with workspace_read).`;
  }

  async join(agent: string, ref: string): Promise<{ workspace: string; status: string }> {
    const { name, host } = await this.locate(ref);
    const address = this.bridge.address(agent);
    if (host === this.me) return { workspace: `${name}@${host}`, status: this.hostJoin(name, address) };
    this.db.prepare("INSERT OR IGNORE INTO ws_remote (workspace, host, agent) VALUES (?, ?, ?)").run(name, host, agent);
    const { status } = z.object({ status: z.string() }).parse(await this.remote(host, "join", { workspace: name, agent }));
    this.bump();
    return { workspace: `${name}@${host}`, status };
  }

  async leave(agent: string, ref: string): Promise<void> {
    const { name, host } = await this.locate(ref);
    if (host === this.me) return this.hostLeave(name, this.bridge.address(agent));
    await this.remote(host, "leave", { workspace: name, agent });
    this.db.prepare("DELETE FROM ws_remote WHERE workspace = ? AND host = ? AND agent = ?").run(name, host, agent);
    this.bump();
  }

  async publish(agent: string, ref: string, input: PostInput): Promise<Post> {
    const { name, host } = await this.locate(ref);
    const to = input.to?.map((t) => this.agentAddress(t));
    const payload = { ...input, to };
    if (host === this.me) return this.hostPost(name, this.bridge.address(agent), payload);
    return postSchema.parse(await this.remote(host, "post", { workspace: name, agent, input: payload }));
  }

  async read(agent: string, ref: string, all: boolean): Promise<(Post & { trust: Trust })[]> {
    const { name, host } = await this.locate(ref);
    const posts =
      host === this.me
        ? this.hostRead(name, this.bridge.address(agent), all)
        : z.array(postSchema).parse(await this.remote(host, "read", { workspace: name, agent, all }));
    if (host !== this.me) this.db.prepare("UPDATE ws_remote SET unread = 0 WHERE workspace = ? AND host = ? AND agent = ?").run(name, host, agent);
    return posts.map((p) => ({ ...p, trust: this.trust(host, p.author) }));
  }

  async mode(agent: string, ref: string, mode: Mode): Promise<void> {
    const { name, host } = await this.locate(ref);
    if (host === this.me) return this.hostMode(name, this.bridge.address(agent), mode);
    await this.remote(host, "mode", { workspace: name, agent, mode });
  }

  async follow(agent: string, ref: string, postId: string, on: boolean): Promise<void> {
    const { name, host } = await this.locate(ref);
    if (host === this.me) return this.hostFollow(name, this.bridge.address(agent), postId, on);
    await this.remote(host, "follow", { workspace: name, agent, post: postId, on });
  }

  async setStatus(agent: string, ref: string, text: string): Promise<void> {
    const { name, host } = await this.locate(ref);
    if (host === this.me) return this.hostStatus(name, this.bridge.address(agent), text);
    await this.remote(host, "status", { workspace: name, agent, text });
  }

  bump(): void {
    this.revision++;
    if (this.emitting !== undefined) return;
    this.emitting = setTimeout(() => {
      this.emitting = undefined;
      this.bridge.emit("board", this.revision);
    }, BOARD_EMIT_MS);
    this.emitting.unref();
  }

  private changed(name: string): void {
    this.bump();
    const nodes = new Set(
      this.db
        .prepare("SELECT address FROM ws_members WHERE workspace = ? AND status = 'joined'")
        .all(name)
        .map((r) => nodeOf(String(r.address)))
        .filter((node) => node !== this.me),
    );
    for (const node of nodes) {
      const peer = this.bridge.store.peer(node);
      if (peer === undefined) continue;
      void peerRequest(peer, this.bridge.identity, "POST", "/workspaces/changed", { json: { workspace: name } }).catch(() => {});
    }
  }

  private receiveChanged(peer: Peer, workspace: string): void {
    const row = this.db.prepare("SELECT 1 FROM ws_remote WHERE workspace = ? AND host = ?").get(workspace, peer.node);
    if (row === undefined) throw new PeerError(404, `no agent here is in workspace ${workspace}@${peer.node}`);
    const entry = this.remoteBoards.get(`${workspace}@${peer.node}`);
    if (entry !== undefined) entry.fetched = 0;
    this.bump();
  }

  hostBoard(name: string): Board {
    const { desk } = this.hosted(name);
    const named = (address: string) => {
      const { node, agent } = splitAddress(address);
      const agentName = node === this.me ? this.bridge.store.session(agent)?.name : undefined;
      return agentName === undefined ? { address } : { address, name: agentName };
    };
    const statuses = this.db
      .prepare("SELECT address, text, updated FROM ws_status WHERE workspace = ? ORDER BY updated DESC")
      .all(name)
      .map((r) => ({ ...named(String(r.address)), text: String(r.text), updated: String(r.updated) }));
    const decisions = this.db
      .prepare(
        `SELECT q.body AS question, a.body AS answer, a.author, a.created FROM ws_posts a
         JOIN ws_posts q ON q.workspace = a.workspace AND q.id = a.reply_to
         WHERE a.workspace = ? AND a.kind = 'answer' AND a.source = 'user' ORDER BY a.seq DESC LIMIT ?`,
      )
      .all(name, BOARD_DECISIONS * 10)
      .map((r) => ({ question: String(r.question), answer: String(r.answer), author: String(r.author), created: String(r.created) }));
    const recentlyDone = this.db
      .prepare("SELECT * FROM ws_todos WHERE workspace = ? AND done_by IS NOT NULL ORDER BY done_at DESC, seq DESC LIMIT ?")
      .all(name, BOARD_RECENTLY_DONE)
      .map(toTodo);
    const done = Number(this.db.prepare("SELECT COUNT(*) AS n FROM ws_todos WHERE workspace = ? AND done_by IS NOT NULL").get(name)?.n ?? 0);
    return {
      workspace: `${name}@${this.me}`,
      desk: named(desk),
      overview: statuses.find((s) => s.address === desk)?.text ?? null,
      statuses: statuses.filter((s) => s.address !== desk),
      questions: this.hostQuestions(name)
        .slice(0, BOARD_QUESTIONS)
        .map((q) => ({ id: q.id, author: q.author, body: q.body, details: q.details, created: q.created })),
      decisions,
      todos: { open: this.hostTodos(name, false), recentlyDone, done },
    };
  }

  private viewed(board: Board, ref: string, host: string): Board {
    const trust = (address: string) => this.trust(host, address);
    const fromUser = <T extends { source: "user" | null; addedBy: string }>(todo: T): T =>
      todo.source === "user" && trust(todo.addedBy) === "untrusted" ? { ...todo, source: null } : todo;
    return {
      ...board,
      workspace: ref,
      statuses: board.statuses.map((s) => ({ ...s, trust: trust(s.address) })),
      questions: board.questions.map((q) => ({ ...q, trust: trust(q.author) })),
      decisions: board.decisions.filter((d) => d.author !== undefined && trust(d.author) !== "untrusted").slice(0, BOARD_DECISIONS),
      todos: { ...board.todos, open: board.todos.open.map(fromUser), recentlyDone: board.todos.recentlyDone.map(fromUser) },
    };
  }

  async boards(agent: string): Promise<Board[]> {
    const local = this.db
      .prepare("SELECT workspace FROM ws_members WHERE address = ? AND status = 'joined' ORDER BY workspace")
      .all(this.bridge.address(agent))
      .map((r) => this.viewed(this.hostBoard(String(r.workspace)), `${String(r.workspace)}@${this.me}`, this.me));
    const remotes = this.db.prepare("SELECT workspace, host FROM ws_remote WHERE agent = ? ORDER BY workspace, host").all(agent);
    const remote = await Promise.all(
      remotes.map(async (r) => {
        const [workspace, host] = [String(r.workspace), String(r.host)];
        const ref = `${workspace}@${host}`;
        const entry = this.remoteBoards.get(ref) ?? { board: undefined, fetched: 0, refreshing: undefined };
        this.remoteBoards.set(ref, entry);
        const ttl = entry.board === undefined ? FAILED_BOARD_TTL_MS : REMOTE_BOARD_TTL_MS;
        if (Date.now() - entry.fetched >= ttl) {
          entry.refreshing ??= this.remote(host, "board", { workspace, agent })
            .then((reply) => {
              entry.board = boardSchema.parse(reply);
              this.bump();
            })
            .catch(() => {})
            .finally(() => {
              entry.fetched = Date.now();
              entry.refreshing = undefined;
            });
          if (entry.board === undefined) await Promise.race([entry.refreshing, sleep(FIRST_BOARD_WAIT_MS)]);
        }
        return entry.board === undefined ? undefined : this.viewed(entry.board, ref, host);
      }),
    );
    return [...local, ...remote.filter((board) => board !== undefined)];
  }

  async list(agent: string): Promise<{ workspace: string; desk?: string; members?: unknown; unread: number; error?: string }[]> {
    const address = this.bridge.address(agent);
    const unread = new Map(this.unread(agent).map((u) => [u.workspace, u.unread]));
    const local = this.db
      .prepare("SELECT workspace FROM ws_members WHERE address = ?")
      .all(address)
      .map((r) => String(r.workspace))
      .map((name) => ({ workspace: `${name}@${this.me}`, ...this.hostInfo(name), unread: unread.get(`${name}@${this.me}`) ?? 0 }));
    const remotes = this.db.prepare("SELECT workspace, host FROM ws_remote WHERE agent = ?").all(agent);
    const remote = await Promise.all(
      remotes.map(async (r) => {
        const ref = `${String(r.workspace)}@${String(r.host)}`;
        try {
          const info = await this.remote(String(r.host), "info", { workspace: String(r.workspace), agent });
          return { workspace: ref, ...(info as object), unread: unread.get(ref) ?? 0 };
        } catch (error) {
          return { workspace: ref, unread: unread.get(ref) ?? 0, error: String(error) };
        }
      }),
    );
    return [...local, ...remote];
  }

  async todos(agent: string, ref: string, all: boolean): Promise<(Todo & { trust: Trust })[]> {
    const { name, host } = await this.locate(ref);
    const address = this.bridge.address(agent);
    if (host === this.me) this.requireMember(name, address);
    const todos =
      host === this.me
        ? this.hostTodos(name, all)
        : z.array(todoSchema).parse(await this.remote(host, "todos", { workspace: name, agent, all }));
    return todos.map((t) => ({ ...t, trust: this.trust(host, t.addedBy) }));
  }

  async todo(agent: string, ref: string, change: TodoChange): Promise<Todo & { trust: Trust }> {
    const { name, host } = await this.locate(ref);
    const todo =
      host === this.me
        ? this.hostTodo(name, this.bridge.address(agent), change)
        : todoSchema.parse(await this.remote(host, "todo", { workspace: name, agent, change }));
    return { ...todo, trust: this.trust(host, todo.addedBy) };
  }

  private async everywhere<T>(local: (name: string) => T[], op: string, schema: z.ZodType<T>, extra: object = {}) {
    const hosted = this.db
      .prepare("SELECT name FROM ws_workspaces ORDER BY name")
      .all()
      .flatMap((r) => local(String(r.name)).map((item) => ({ workspace: `${String(r.name)}@${this.me}`, item })));
    const remotes = this.db.prepare("SELECT DISTINCT workspace, host FROM ws_remote").all();
    const remote = await Promise.all(
      remotes.map(async (r) => {
        const items = await this.remote(String(r.host), op, { workspace: String(r.workspace), ...extra }).catch(() => []);
        return z
          .array(schema)
          .catch([])
          .parse(items)
          .map((item) => ({ workspace: `${String(r.workspace)}@${String(r.host)}`, item }));
      }),
    );
    return [...hosted, ...remote.flat()];
  }

  async questions(): Promise<{ workspace: string; post: Post }[]> {
    const found = await this.everywhere((name) => this.hostQuestions(name), "questions", postSchema);
    return found.map(({ workspace, item }) => ({ workspace, post: item }));
  }

  async allTodos(all: boolean): Promise<{ workspace: string; todo: Todo & { trust: Trust } }[]> {
    const found = await this.everywhere((name) => this.hostTodos(name, all), "todos", todoSchema, { all });
    return found.map(({ workspace, item }) => ({
      workspace,
      todo: { ...item, trust: this.trust(workspace.slice(workspace.indexOf("@") + 1), item.addedBy) },
    }));
  }

  async resolve(ref: string): Promise<string> {
    const { name, host } = await this.locate(ref);
    const known =
      host === this.me
        ? this.db.prepare("SELECT 1 FROM ws_workspaces WHERE name = ?").get(name)
        : this.db.prepare("SELECT 1 FROM ws_remote WHERE workspace = ? AND host = ?").get(name, host);
    if (known === undefined) throw new Error(`no agent here is in workspace ${name}@${host}`);
    return `${name}@${host}`;
  }

  private async actingFor(agent: string, workspace: string): Promise<string> {
    const { name, host } = await this.locate(workspace);
    const inside =
      host === this.me
        ? this.db
            .prepare(
              `SELECT m.address FROM ws_members m JOIN ws_workspaces w ON w.name = m.workspace
               WHERE m.workspace = ? AND m.status = 'joined' ORDER BY m.address = w.desk DESC, m.address`,
            )
            .all(name)
            .map((r) => String(r.address))
            .filter((address) => nodeOf(address) === this.me)
            .map((address) => splitAddress(address).agent)
        : this.db.prepare("SELECT agent FROM ws_remote WHERE workspace = ? AND host = ? ORDER BY agent").all(name, host).map((r) => String(r.agent));
    if (inside.includes(agent)) return agent;
    if (inside.length > 0) return inside[0];
    const joined = await this.join(agent, workspace);
    if (joined.status === "joined") return agent;
    await this.leave(agent, workspace);
    throw new Error(`no agent here is in ${workspace} yet; ask its host to let one in`);
  }

  async answerAsUser(agent: string, target: string, text: string): Promise<{ workspace: string; post: Post }> {
    const at = target.indexOf("@");
    const questionId = at === -1 ? target : target.slice(0, at);
    const workspace = at === -1 ? undefined : await this.resolve(target.slice(at + 1));
    const matches = (await this.questions()).filter((q) => q.post.id === questionId && (workspace === undefined || q.workspace === workspace));
    if (matches.length === 0) throw new Error(`no open question ${target}`);
    if (matches.length > 1) throw new Error(`question ${questionId} exists in ${matches.map((m) => m.workspace).join(" and ")}; answer ${questionId}@<workspace>`);
    const question = matches[0];
    const actor = await this.actingFor(agent, question.workspace);
    const post = await this.publish(actor, question.workspace, { kind: "answer", body: text, replyTo: questionId, source: "user" });
    return { workspace: question.workspace, post };
  }

  async addTodoAsUser(agent: string, ref: string, text: string): Promise<{ workspace: string; todo: Todo }> {
    const { name, host } = await this.locate(ref);
    const workspace = `${name}@${host}`;
    const actor = await this.actingFor(agent, workspace);
    return { workspace, todo: await this.todo(actor, workspace, { action: "add", text, source: "user" }) };
  }

  async changeTodoAsUser(
    agent: string,
    id: string,
    action: "done" | "reopen" | "remove",
    ref?: string,
  ): Promise<{ workspace: string; todo: Todo }> {
    const workspace = ref === undefined ? undefined : await this.resolve(ref);
    const matches = (await this.allTodos(true)).filter((t) => t.todo.id === id && (workspace === undefined || t.workspace === workspace));
    if (matches.length === 0) throw new Error(`no todo ${id}${workspace === undefined ? "" : ` in ${workspace}`}`);
    if (matches.length > 1) throw new Error(`todo ${id} exists in ${matches.map((m) => m.workspace).join(" and ")}; add the workspace`);
    const found = matches[0];
    const actor = await this.actingFor(agent, found.workspace);
    return { workspace: found.workspace, todo: await this.todo(actor, found.workspace, { action, id }) };
  }

  handlePeer(peer: Peer, op: string, payload: unknown): unknown {
    const body = z.object({ workspace: z.string(), agent: z.string().optional() }).passthrough().safeParse(payload);
    if (!body.success) throw new PeerError(400, body.error.message);
    const { workspace } = body.data;
    if (op === "questions") {
      this.requireAnyMemberFrom(workspace, peer);
      return this.hostQuestions(workspace);
    }
    const all = body.data.all === true;
    if (op === "todos" && body.data.agent === undefined) {
      this.requireAnyMemberFrom(workspace, peer);
      return this.hostTodos(workspace, all);
    }
    if (op === "notify") {
      this.receiveNotice(peer, payload);
      return { ok: true };
    }
    if (op === "changed") {
      this.receiveChanged(peer, workspace);
      return { ok: true };
    }
    const agent = body.data.agent;
    if (agent === undefined) throw new PeerError(400, "agent is required");
    assertName("agent", agent);
    const address = `${peer.node}/${agent}`;
    const extra = body.data as Record<string, unknown>;
    switch (op) {
      case "join":
        return { status: this.hostJoin(workspace, address, peer) };
      case "leave":
        this.hostLeave(workspace, address);
        return { ok: true };
      case "post":
        return this.hostPost(workspace, address, extra.input);
      case "read":
        return this.hostRead(workspace, address, extra.all === true);
      case "mode":
        this.hostMode(workspace, address, z.enum(MODES).parse(extra.mode));
        return { ok: true };
      case "follow":
        this.hostFollow(workspace, address, z.string().parse(extra.post), extra.on === true);
        return { ok: true };
      case "todos":
        this.requireMember(workspace, address);
        return this.hostTodos(workspace, all);
      case "todo":
        return this.hostTodo(workspace, address, extra.change);
      case "info":
        this.requireMember(workspace, address);
        return this.hostInfo(workspace);
      case "status":
        this.hostStatus(workspace, address, z.string().parse(extra.text));
        return { ok: true };
      case "board":
        this.requireMember(workspace, address);
        return this.hostBoard(workspace);
      default:
        throw new PeerError(404, "not found");
    }
  }

  private requireAnyMemberFrom(name: string, peer: Peer): void {
    this.hosted(name);
    const row = this.db
      .prepare("SELECT 1 FROM ws_members WHERE workspace = ? AND status = 'joined' AND substr(address, 1, length(?) + 1) = ? || '/'")
      .get(name, peer.node, peer.node);
    if (row === undefined) throw new PeerError(403, `no agent of ${peer.node} is in "${name}"`);
  }
}
