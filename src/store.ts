import { randomBytes } from "node:crypto";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";

export type MessageState = "queued" | "held_by_receiver" | "held" | "delivered" | "read" | "failed";
export type ConversationStatus = "pending" | "approved" | "revoked" | "expired";
export const MACHINE_LEVELS = ["unknown", "known", "trusted", "blocked"] as const;
export type MachineLevel = (typeof MACHINE_LEVELS)[number];

export interface Attachment {
  name: string;
  sha256: string;
  size: number;
}

export interface Message {
  id: string;
  thread: string;
  inReplyTo: string | null;
  from: string;
  fromName: string | null;
  to: string;
  subject: string;
  body: string;
  attachments: Attachment[];
  created: string;
  state: MessageState;
  readAt: string | null;
  lastError: string | null;
}

export interface Conversation {
  thread: string;
  agent: string;
  peer: string;
  status: ConversationStatus;
  created: string;
  lastActivity: string;
}

export interface Peer {
  node: string;
  url: string;
  cert: string;
  fingerprint: string;
  verified: boolean;
  firstSeen: string;
}

export interface ConversationRequest {
  thread: string;
  from: string;
  node: string;
  fingerprint: string;
  subject: string;
  held: number;
  created: string;
}

export interface Receipt {
  id: string;
  from: string;
  state: "delivered" | "read" | "expired";
  at: string;
}

export interface AgentSession {
  id: string;
  name: string;
  folder: string;
  clientSession: string | null;
  namedAt: string | null;
  lastSeen: string;
  mergedInto: string | null;
}

export function newId(): string {
  return randomBytes(6).toString("hex");
}

export function now(): string {
  return new Date().toISOString();
}

export function nodeOf(address: string): string {
  return address.split("/")[0];
}

type Row = Record<string, SQLOutputValue>;

const OF_NODE = (column: string) => `substr(${column}, 1, length(?) + 1) = ? || '/'`;

function toMessage(row: Row): Message {
  return {
    id: String(row.id),
    thread: String(row.thread),
    inReplyTo: row.in_reply_to === null ? null : String(row.in_reply_to),
    from: String(row.from_addr),
    fromName: row.from_name === null ? null : String(row.from_name),
    to: String(row.to_addr),
    subject: String(row.subject),
    body: String(row.body),
    attachments: JSON.parse(String(row.attachments)) as Attachment[],
    created: String(row.created),
    state: String(row.state) as MessageState,
    readAt: row.read_at === null ? null : String(row.read_at),
    lastError: row.last_error === null ? null : String(row.last_error),
  };
}

function toPeer(row: Row): Peer {
  return {
    node: String(row.node),
    url: String(row.url),
    cert: String(row.cert),
    fingerprint: String(row.fingerprint),
    verified: row.trusted === 1,
    firstSeen: String(row.first_seen),
  };
}

function toSession(row: Row): AgentSession {
  return {
    id: String(row.id),
    name: String(row.name),
    folder: String(row.folder),
    clientSession: row.client_session === null ? null : String(row.client_session),
    namedAt: row.named_at === null ? null : String(row.named_at),
    lastSeen: String(row.last_seen),
    mergedInto: row.merged_into === null ? null : String(row.merged_into),
  };
}

function toConversation(row: Row): Conversation {
  return {
    thread: String(row.thread),
    agent: String(row.agent),
    peer: String(row.peer),
    status: String(row.status) as ConversationStatus,
    created: String(row.created),
    lastActivity: String(row.last_activity),
  };
}

export class Store {
  readonly db: DatabaseSync;

  constructor(
    file: string,
    private readonly idleHours: number,
  ) {
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        thread TEXT NOT NULL,
        in_reply_to TEXT,
        from_addr TEXT NOT NULL,
        to_addr TEXT NOT NULL,
        subject TEXT NOT NULL,
        body TEXT NOT NULL,
        attachments TEXT NOT NULL,
        created TEXT NOT NULL,
        state TEXT NOT NULL,
        read_at TEXT,
        receipt_pending INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        sender_fp TEXT
      );
      CREATE INDEX IF NOT EXISTS messages_to ON messages (to_addr, state);
      CREATE INDEX IF NOT EXISTS messages_thread ON messages (thread);
      CREATE TABLE IF NOT EXISTS conversations (
        thread TEXT NOT NULL,
        agent TEXT NOT NULL,
        peer TEXT NOT NULL,
        status TEXT NOT NULL,
        created TEXT NOT NULL,
        last_activity TEXT NOT NULL,
        PRIMARY KEY (thread, agent, peer)
      );
      CREATE TABLE IF NOT EXISTS peers (
        fingerprint TEXT PRIMARY KEY,
        node TEXT NOT NULL,
        url TEXT NOT NULL,
        cert TEXT NOT NULL,
        trusted INTEGER NOT NULL,
        first_seen TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS trusted_node ON peers (node) WHERE trusted = 1;
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        folder TEXT NOT NULL,
        client_session TEXT UNIQUE,
        named_at TEXT,
        last_seen TEXT NOT NULL,
        merged_into TEXT
      );
      CREATE TABLE IF NOT EXISTS machine_levels (
        fingerprint TEXT PRIMARY KEY,
        level TEXT NOT NULL
      );
      DROP TABLE IF EXISTS contacts;
      UPDATE conversations SET status = 'approved' WHERE status = 'pending' AND EXISTS (
        SELECT 1 FROM messages m WHERE m.thread = conversations.thread AND m.to_addr = conversations.peer
          AND m.from_addr LIKE '%/' || conversations.agent AND m.state != 'held'
      );
      UPDATE messages SET state = 'delivered', receipt_pending = 1 WHERE state = 'held' AND EXISTS (
        SELECT 1 FROM conversations c WHERE c.thread = messages.thread AND c.peer = messages.from_addr
          AND messages.to_addr LIKE '%/' || c.agent AND c.status = 'approved'
      ) AND EXISTS (SELECT 1 FROM peers p WHERE p.fingerprint = messages.sender_fp AND p.trusted = 1
      );
      UPDATE messages SET state = 'queued' WHERE state = 'awaiting_approval';
    `);
    const hasOldTrust = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'always_accept'").get();
    if (hasOldTrust !== undefined) {
      this.db.exec(`
        INSERT OR IGNORE INTO machine_levels (fingerprint, level) SELECT fingerprint, 'known' FROM always_accept;
        DROP TABLE always_accept;
      `);
    }
    this.db.exec("DROP TABLE IF EXISTS listed_agents; DROP TABLE IF EXISTS own_machines;");
    const hasOldAgents = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agents'").get();
    if (hasOldAgents !== undefined) {
      this.db.prepare("INSERT OR IGNORE INTO sessions (id, name, folder, last_seen) SELECT name, name, name, ? FROM agents").run(now());
      this.db.exec("DROP TABLE agents");
    }
    const messageColumns = this.db.prepare("PRAGMA table_info(messages)").all().map((row) => String(row.name));
    if (!messageColumns.includes("from_name")) this.db.exec("ALTER TABLE messages ADD COLUMN from_name TEXT");
  }

  close(): void {
    this.db.close();
  }

  insertMessage(m: Message, senderFingerprint: string | null = null): boolean {
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO messages
         (id, thread, in_reply_to, from_addr, from_name, to_addr, subject, body, attachments, created, state, read_at, sender_fp)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        m.id,
        m.thread,
        m.inReplyTo,
        m.from,
        m.fromName,
        m.to,
        m.subject,
        m.body,
        JSON.stringify(m.attachments),
        m.created,
        m.state,
        m.readAt,
        senderFingerprint,
      );
    return result.changes > 0;
  }

  message(id: string): Message | undefined {
    const row = this.db.prepare("SELECT * FROM messages WHERE id = ?").get(id);
    return row && toMessage(row);
  }

  received(address: string, unreadOnly: boolean, limit: number): Message[] {
    const states = unreadOnly ? "('delivered')" : "('delivered', 'read')";
    return this.db
      .prepare(`SELECT * FROM messages WHERE to_addr = ? AND state IN ${states} ORDER BY rowid DESC LIMIT ?`)
      .all(address, limit)
      .map(toMessage);
  }

  sent(address: string, limit: number): Message[] {
    return this.db
      .prepare("SELECT * FROM messages WHERE from_addr = ? ORDER BY rowid DESC LIMIT ?")
      .all(address, limit)
      .map(toMessage);
  }

  unread(address: string): Message[] {
    return this.db
      .prepare("SELECT * FROM messages WHERE to_addr = ? AND state = 'delivered' ORDER BY rowid")
      .all(address)
      .map(toMessage);
  }

  markRead(address: string, ids: string[], localNode: string): string[] {
    const marked: string[] = [];
    const update = this.db.prepare(
      `UPDATE messages SET state = 'read', read_at = ?, receipt_pending = ?
       WHERE id = ? AND to_addr = ? AND state = 'delivered'`,
    );
    for (const id of ids) {
      const remote = nodeOf(this.message(id)?.from ?? localNode) !== localNode;
      if (update.run(now(), remote ? 1 : 0, id, address).changes > 0) marked.push(id);
    }
    return marked;
  }

  queued(): Message[] {
    return this.db.prepare("SELECT * FROM messages WHERE state = 'queued' ORDER BY rowid").all().map(toMessage);
  }

  markSent(id: string, state: "delivered" | "held_by_receiver"): void {
    this.db.prepare("UPDATE messages SET state = ?, last_error = NULL WHERE id = ? AND state = 'queued'").run(state, id);
  }

  markFailed(id: string, error: string): void {
    this.db.prepare("UPDATE messages SET state = 'failed', last_error = ? WHERE id = ? AND state = 'queued'").run(error, id);
  }

  recordError(id: string, error: string): void {
    this.db.prepare("UPDATE messages SET last_error = ? WHERE id = ?").run(error, id);
  }

  hasAttachment(address: string, sha256: string): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM messages, json_each(messages.attachments) AS a
           WHERE (to_addr = ? OR from_addr = ?) AND json_extract(a.value, '$.sha256') = ? LIMIT 1`,
        )
        .get(address, address, sha256) !== undefined
    );
  }

  pendingReceipts(): Receipt[] {
    return this.db
      .prepare("SELECT id, from_addr, state, read_at, created FROM messages WHERE receipt_pending = 1 ORDER BY rowid")
      .all()
      .map((row) => ({
        id: String(row.id),
        from: String(row.from_addr),
        state: row.state === "read" ? "read" : row.state === "failed" ? "expired" : "delivered",
        at: String(row.read_at ?? row.created),
      }));
  }

  clearReceipt(id: string): void {
    this.db.prepare("UPDATE messages SET receipt_pending = 0 WHERE id = ?").run(id);
  }

  expireSent(peerNode: string, id: string): Message | undefined {
    const row = this.db
      .prepare(
        `UPDATE messages SET state = 'failed', last_error = 'the recipient never came back to read it'
         WHERE id = ? AND state IN ('held_by_receiver', 'delivered') AND ${OF_NODE("to_addr")} RETURNING *`,
      )
      .get(id, peerNode, peerNode);
    return row && toMessage(row);
  }

  applyReceipt(peerNode: string, id: string, state: "delivered" | "read", at: string): void {
    const from = state === "read" ? "('held_by_receiver', 'delivered')" : "('held_by_receiver')";
    this.db
      .prepare(
        `UPDATE messages SET
           state = CASE WHEN ? = 'delivered' AND attachments != '[]' THEN 'queued' ELSE ? END,
           read_at = CASE WHEN ? = 'read' THEN ? ELSE read_at END
         WHERE id = ? AND state IN ${from} AND ${OF_NODE("to_addr")}`,
      )
      .run(state, state, state, at, id, peerNode, peerNode);
  }

  heldIn(thread: string, address: string): Message[] {
    return this.db
      .prepare("SELECT * FROM messages WHERE thread = ? AND to_addr = ? AND state = 'held' ORDER BY rowid")
      .all(thread, address)
      .map(toMessage);
  }

  conversationRequests(address: string): ConversationRequest[] {
    return this.db
      .prepare(
        `SELECT m.thread, m.from_addr, m.sender_fp, p.node, MIN(m.subject) AS subject, COUNT(*) AS held, MIN(m.created) AS created
         FROM messages m JOIN peers p ON p.fingerprint = m.sender_fp
         WHERE m.to_addr = ? AND m.state = 'held'
         GROUP BY m.thread, m.from_addr, m.sender_fp ORDER BY created`,
      )
      .all(address)
      .map((row) => ({
        thread: String(row.thread),
        from: String(row.from_addr),
        node: String(row.node),
        fingerprint: String(row.sender_fp),
        subject: String(row.subject),
        held: Number(row.held),
        created: String(row.created),
      }));
  }

  heldFromMachine(fingerprint: string): Message[] {
    return this.db.prepare("SELECT * FROM messages WHERE sender_fp = ? AND state = 'held' ORDER BY rowid").all(fingerprint).map(toMessage);
  }

  release(id: string): void {
    this.db.prepare("UPDATE messages SET state = 'delivered', receipt_pending = 1 WHERE id = ? AND state = 'held'").run(id);
  }

  private expireIdle(): void {
    const cutoff = new Date(Date.now() - this.idleHours * 3600_000).toISOString();
    this.db
      .prepare("UPDATE conversations SET status = 'expired' WHERE status = 'approved' AND last_activity < ?")
      .run(cutoff);
  }

  conversation(thread: string, agent: string, peer: string): Conversation | undefined {
    const row = this.db
      .prepare("SELECT * FROM conversations WHERE thread = ? AND agent = ? AND peer = ?")
      .get(thread, agent, peer);
    return row && toConversation(row);
  }

  isApproved(thread: string, agent: string, peer: string): boolean {
    this.expireIdle();
    return this.conversation(thread, agent, peer)?.status === "approved";
  }

  outgoing(thread: string, agent: string, peer: string): void {
    this.db
      .prepare(
        `INSERT INTO conversations (thread, agent, peer, status, created, last_activity)
         VALUES (?, ?, ?, 'approved', ?, ?)
         ON CONFLICT (thread, agent, peer) DO UPDATE SET
           status = CASE WHEN status = 'revoked' THEN 'revoked' ELSE 'approved' END,
           last_activity = excluded.last_activity`,
      )
      .run(thread, agent, peer, now(), now());
  }

  incoming(thread: string, agent: string, peer: string): void {
    this.expireIdle();
    this.db
      .prepare(
        `INSERT INTO conversations (thread, agent, peer, status, created, last_activity)
         VALUES (?, ?, ?, 'pending', ?, ?)
         ON CONFLICT (thread, agent, peer) DO UPDATE SET last_activity = excluded.last_activity`,
      )
      .run(thread, agent, peer, now(), now());
  }

  approve(thread: string, agent: string): Conversation[] {
    return this.db
      .prepare("UPDATE conversations SET status = 'approved', last_activity = ? WHERE thread = ? AND agent = ? RETURNING *")
      .all(now(), thread, agent)
      .map(toConversation);
  }

  revoke(thread: string, agent: string): number {
    return this.db.prepare("UPDATE conversations SET status = 'revoked' WHERE thread = ? AND agent = ?").run(thread, agent)
      .changes as number;
  }

  conversations(agent: string): Conversation[] {
    this.expireIdle();
    return this.db
      .prepare("SELECT * FROM conversations WHERE agent = ? ORDER BY last_activity DESC")
      .all(agent)
      .map(toConversation);
  }

  peer(node: string): Peer | undefined {
    const row = this.db.prepare("SELECT * FROM peers WHERE node = ? AND trusted = 1").get(node);
    return row && toPeer(row);
  }

  peerByFingerprint(fingerprint: string): Peer | undefined {
    const row = this.db.prepare("SELECT * FROM peers WHERE fingerprint = ?").get(fingerprint);
    return row && toPeer(row);
  }

  peersNamed(node: string): Peer[] {
    return this.db.prepare("SELECT * FROM peers WHERE node = ?").all(node).map(toPeer);
  }

  peers(): Peer[] {
    return this.db.prepare("SELECT * FROM peers WHERE trusted = 1 ORDER BY node").all().map(toPeer);
  }

  untrustedCount(): number {
    return Number(this.db.prepare("SELECT COUNT(*) AS n FROM peers WHERE trusted = 0").get()?.n ?? 0);
  }

  addPeer(peer: Omit<Peer, "firstSeen">): void {
    this.db
      .prepare("INSERT INTO peers (fingerprint, node, url, cert, trusted, first_seen) VALUES (?, ?, ?, ?, ?, ?)")
      .run(peer.fingerprint, peer.node, peer.url, peer.cert, peer.verified ? 1 : 0, now());
  }

  verifyPeer(fingerprint: string): void {
    this.db.prepare("UPDATE peers SET trusted = 1 WHERE fingerprint = ?").run(fingerprint);
  }

  setPeerUrl(fingerprint: string, url: string): void {
    this.db.prepare("UPDATE peers SET url = ? WHERE fingerprint = ?").run(url, fingerprint);
  }

  level(fingerprint: string): MachineLevel {
    const row = this.db.prepare("SELECT level FROM machine_levels WHERE fingerprint = ?").get(fingerprint);
    return row === undefined ? "unknown" : (String(row.level) as MachineLevel);
  }

  setLevel(fingerprint: string, level: MachineLevel): void {
    if (level === "unknown") {
      this.db.prepare("DELETE FROM machine_levels WHERE fingerprint = ?").run(fingerprint);
      return;
    }
    this.db
      .prepare(
        "INSERT INTO machine_levels (fingerprint, level) VALUES (?, ?) ON CONFLICT (fingerprint) DO UPDATE SET level = excluded.level",
      )
      .run(fingerprint, level);
  }

  forgetPeer(fingerprint: string): boolean {
    const peer = this.peerByFingerprint(fingerprint);
    if (peer === undefined) return false;
    if (peer.verified) {
      this.db
        .prepare(`UPDATE messages SET state = 'failed', last_error = 'machine was forgotten' WHERE state = 'queued' AND ${OF_NODE("to_addr")}`)
        .run(peer.node, peer.node);
      this.db.prepare(`UPDATE conversations SET status = 'revoked' WHERE ${OF_NODE("peer")}`).run(peer.node, peer.node);
    }
    this.db.prepare("DELETE FROM messages WHERE state = 'held' AND sender_fp = ?").run(fingerprint);
    this.db.prepare("DELETE FROM machine_levels WHERE fingerprint = ?").run(fingerprint);
    return this.db.prepare("DELETE FROM peers WHERE fingerprint = ?").run(fingerprint).changes > 0;
  }

  approvedWithNode(node: string): boolean {
    this.expireIdle();
    return (
      this.db.prepare(`SELECT 1 FROM conversations WHERE status = 'approved' AND ${OF_NODE("peer")}`).get(node, node) !==
      undefined
    );
  }

  session(id: string): AgentSession | undefined {
    const row = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id);
    return row && toSession(row);
  }

  sessionByClient(clientSession: string): AgentSession | undefined {
    const row = this.db.prepare("SELECT * FROM sessions WHERE client_session = ?").get(clientSession);
    return row && toSession(row);
  }

  createSession(id: string, name: string, folder: string, clientSession: string | null): AgentSession {
    this.db
      .prepare("INSERT INTO sessions (id, name, folder, client_session, last_seen) VALUES (?, ?, ?, ?, ?)")
      .run(id, name, folder, clientSession, now());
    return this.session(id)!;
  }

  setClientSession(id: string, clientSession: string): void {
    this.db.prepare("UPDATE sessions SET client_session = ? WHERE id = ?").run(clientSession, id);
  }

  rename(id: string, name: string, chosen: boolean): void {
    this.db
      .prepare("UPDATE sessions SET name = ?, named_at = CASE WHEN ? THEN ? ELSE named_at END WHERE id = ?")
      .run(name, chosen ? 1 : 0, now(), id);
  }

  touchSession(id: string): void {
    this.db.prepare("UPDATE sessions SET last_seen = ? WHERE id = ?").run(now(), id);
  }

  staleSessions(before: string): AgentSession[] {
    return this.db.prepare("SELECT * FROM sessions WHERE last_seen < ? AND merged_into IS NULL").all(before).map(toSession);
  }

  deleteSession(id: string, address: string): Message[] {
    const unread = this.db
      .prepare("SELECT * FROM messages WHERE to_addr = ? AND state IN ('delivered', 'held') ORDER BY rowid")
      .all(address)
      .map(toMessage);
    this.db
      .prepare(
        `UPDATE messages SET last_error = 'expired unread', state = 'failed',
           receipt_pending = (sender_fp IS NOT NULL AND sender_fp IN (SELECT fingerprint FROM peers WHERE trusted = 1))
         WHERE to_addr = ? AND state IN ('delivered', 'held')`,
      )
      .run(address);
    this.db
      .prepare(
        `UPDATE ws_workspaces SET desk = COALESCE((SELECT m.address FROM ws_members m WHERE m.workspace = ws_workspaces.name
           AND m.status = 'joined' AND m.address != ? ORDER BY m.address LIMIT 1), desk) WHERE desk = ?`,
      )
      .run(address, address);
    this.db.prepare("DELETE FROM ws_members WHERE address = ?").run(address);
    this.db.prepare("DELETE FROM ws_follows WHERE address = ?").run(address);
    this.db.prepare("DELETE FROM ws_remote WHERE agent = ?").run(id);
    this.db.prepare("DELETE FROM ws_status WHERE address = ?").run(address);
    this.db.prepare("DELETE FROM sessions WHERE id = ? OR merged_into = ?").run(id, id);
    return unread;
  }

  mergeAgent(from: string, into: string, node: string): void {
    const [fromAddress, intoAddress] = [`${node}/${from}`, `${node}/${into}`];
    this.db.exec("BEGIN");
    try {
      this.db.prepare("UPDATE messages SET to_addr = ? WHERE to_addr = ?").run(intoAddress, fromAddress);
      this.db.prepare("UPDATE messages SET from_addr = ? WHERE from_addr = ?").run(intoAddress, fromAddress);
      this.db.prepare("UPDATE OR IGNORE conversations SET agent = ? WHERE agent = ?").run(into, from);
      this.db.prepare("UPDATE OR IGNORE ws_members SET address = ? WHERE address = ?").run(intoAddress, fromAddress);
      this.db.prepare("UPDATE OR IGNORE ws_follows SET address = ? WHERE address = ?").run(intoAddress, fromAddress);
      this.db.prepare("UPDATE OR IGNORE ws_status SET address = ? WHERE address = ?").run(intoAddress, fromAddress);
      this.db.prepare("DELETE FROM ws_status WHERE address = ?").run(fromAddress);
      this.db.prepare("UPDATE OR IGNORE ws_remote SET agent = ? WHERE agent = ?").run(into, from);
      this.db.prepare("UPDATE ws_workspaces SET desk = ? WHERE desk = ?").run(intoAddress, fromAddress);
      this.db.prepare("DELETE FROM conversations WHERE agent = ?").run(from);
      this.db.prepare("DELETE FROM ws_members WHERE address = ?").run(fromAddress);
      this.db.prepare("DELETE FROM ws_follows WHERE address = ?").run(fromAddress);
      this.db.prepare("DELETE FROM ws_remote WHERE agent = ?").run(from);
      this.db.prepare("UPDATE sessions SET merged_into = ? WHERE id = ? OR merged_into = ?").run(into, from, from);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  retarget(id: string, to: string): void {
    const message = this.message(id);
    if (message === undefined || message.to === to) return;
    const agent = message.from.slice(message.from.indexOf("/") + 1);
    this.db.prepare("UPDATE messages SET to_addr = ? WHERE id = ?").run(to, id);
    this.db
      .prepare("UPDATE OR REPLACE conversations SET peer = ? WHERE thread = ? AND agent = ? AND peer = ?")
      .run(to, message.thread, agent, message.to);
  }
}
