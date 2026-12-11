import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import { z } from "zod";
import { Blobs } from "./blobs.js";
import { assertName, loadConfig, MAX_BODY_BYTES, paths, type Config } from "./config.js";
import { helloAnswer } from "./discovery.js";
import { Sessions } from "./sessions.js";
import {
  newId,
  nodeOf,
  now,
  Store,
  type AgentSession,
  type ConversationRequest,
  type MachineLevel,
  type Message,
  type Peer,
} from "./store.js";
import { fetchCert, peerRequest, PROTOCOL, type Identity } from "./tls.js";
import { Workspaces } from "./workspace.js";

export interface SendInput {
  to: string;
  subject: string;
  body: string;
  attachments: string[];
  inReplyTo?: string;
}

export interface SendResult {
  id: string;
  thread: string;
  to: string;
  state: Message["state"];
  online?: boolean;
  note?: string;
  error?: string;
}

export interface Attempt {
  state: "delivered" | "held_by_receiver" | "failed" | "queued";
  to: string;
  online?: boolean;
  error?: string;
}

export interface Delivery {
  state: "delivered" | "held";
  to: string;
  online: boolean;
}

export interface RequestEvent extends ConversationRequest {
  agent: string;
}

export interface UndeliveredEvent {
  message: Message;
  problem: "held" | "failed" | "retrying" | "expired";
  error?: string;
}

export type RemoteAgents = { agents: { address: string; name: string }[] } | { unreachable: string };

const MAX_UNTRUSTED_PEERS = 50;
const FIRST_ATTEMPT_WAIT_MS = 5_000;
const AGENT_LIST_TIMEOUT_MS = 3_000;

const OFFLINE_NOTE = "the agent is not running; it gets this message when its session resumes, unless the mailbox expires first";
const HELD_NOTE = "the user on the other machine has to accept this conversation first; it is delivered then";
const RETRY_NOTE = "not delivered yet; it is retried in the background and you are told if it fails for good";
const PENDING_NOTE = "still on its way; you are told if it does not arrive";

const singleLine = /^[^\r\n]*$/;

const remoteMessage = z.object({
  id: z.string().regex(/^[0-9a-f]{12}$/),
  thread: z.string().regex(/^[0-9a-f]{12}$/),
  inReplyTo: z.string().regex(/^[0-9a-f]{12}$/).nullable(),
  from: z.string(),
  fromName: z.string().max(64).nullable(),
  to: z.string(),
  subject: z.string().max(1000).regex(singleLine),
  body: z.string(),
  attachments: z.array(
    z.object({
      name: z.string().max(255).regex(singleLine),
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
      size: z.number().int().nonnegative(),
    }),
  ),
  created: z.iso.datetime(),
});

export type RemoteMessage = z.infer<typeof remoteMessage>;

export class PeerError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function splitAddress(address: string): { node: string; agent: string } {
  const parts = address.split("/");
  if (parts.length !== 2) throw new Error(`invalid address "${address}": expected "node/agent"`);
  const [node, agent] = parts;
  assertName("node", node);
  assertName("agent", agent);
  return { node, agent };
}

export function peerUrl(host: string, port: number): string {
  const plain = host.replace(/^::ffff:/, "");
  return `https://${plain.includes(":") ? `[${plain}]` : plain}:${port}`;
}

export class Bridge extends EventEmitter {
  readonly store: Store;
  readonly blobs: Blobs;
  readonly identity: Identity;
  readonly workspaces: Workspaces;
  readonly sessions: Sessions;
  private readonly attempts = new Map<string, (attempt: Attempt) => void>();

  constructor(readonly dir: string) {
    super();
    this.setMaxListeners(0);
    const p = paths(dir);
    const config = this.config();
    this.store = new Store(p.db, config.conversationIdleHours);
    this.blobs = new Blobs(p.blobs);
    this.identity = {
      node: config.node,
      peerPort: config.peerPort,
      cert: readFileSync(p.cert, "utf8"),
      key: readFileSync(p.key, "utf8"),
    };
    this.workspaces = new Workspaces(this);
    this.sessions = new Sessions(this);
  }

  config(): Config {
    return loadConfig(this.dir);
  }

  address(agent: string): string {
    return `${this.identity.node}/${agent}`;
  }

  isRemote(message: Message): boolean {
    return nodeOf(message.from) !== this.identity.node;
  }

  fromTrustedMachine(message: Message): boolean {
    const peer = this.store.peer(nodeOf(message.from));
    return peer !== undefined && this.store.level(peer.fingerprint) === "trusted";
  }

  async resolve(to: string): Promise<string> {
    const at = to.lastIndexOf("@");
    if (at !== -1) {
      const agent = to.slice(0, at);
      assertName("agent", agent);
      return `${await this.contact(to.slice(at + 1))}/${agent}`;
    }
    const { node, agent } = splitAddress(to.includes("/") ? to : this.address(to));
    return node === this.identity.node ? this.address(this.localAgent(agent)) : `${node}/${agent}`;
  }

  localAgent(nameOrId: string): string {
    const id = this.sessions.resolve(nameOrId);
    if (id !== undefined) return id;
    const running = this.sessions.running().map((s) => `${s.name} (${s.id})`);
    throw new Error(`no agent named "${nameOrId}" is running on this machine; running: ${running.join(", ") || "none"}`);
  }

  async contact(host: string): Promise<string> {
    const url = new URL(`https://${host}`);
    const target = peerUrl(url.hostname.replace(/^\[|\]$/g, ""), Number(url.port || this.config().peerPort));
    const endpoint = await fetchCert(target);
    const hello = await peerRequest(endpoint, this.identity, "GET", "/hello");
    if (hello.status !== 200) throw new Error(`${target} answered HTTP ${hello.status}: ${hello.body.trim()}`);
    const { node, protocol } = z.object({ node: z.string(), protocol: z.number().default(1) }).parse(JSON.parse(hello.body));
    if (protocol < PROTOCOL) throw new Error(`${node} at ${target} runs an older agent-bridge; update it there to 0.6.0 or later`);
    assertName("node", node);
    if (node === this.identity.node) throw new Error(`${target} is this machine`);
    this.learnPeer(node, endpoint.fingerprint, endpoint.cert, target, true);
    return node;
  }

  learnPeer(node: string, fingerprint: string, cert: string, url: string, trust: boolean): Peer {
    const trustedUnderName = this.store.peer(node);
    if (trustedUnderName !== undefined && trustedUnderName.fingerprint !== fingerprint) {
      throw new PeerError(403, `machine name "${node}" belongs to another certificate here`);
    }
    const known = this.store.peerByFingerprint(fingerprint);
    if (known !== undefined) {
      if (known.node !== node) throw new PeerError(403, `this certificate belongs to machine "${known.node}", not "${node}"`);
      if (trust && !known.verified) this.store.verifyPeer(fingerprint);
      if (known.url !== url) this.store.setPeerUrl(fingerprint, url);
      return { ...known, url, verified: known.verified || trust };
    }
    if (!trust && this.store.untrustedCount() >= MAX_UNTRUSTED_PEERS) {
      throw new PeerError(429, "too many machines are waiting to be accepted here");
    }
    this.store.addPeer({ node, url, cert, fingerprint, verified: trust });
    return this.store.peerByFingerprint(fingerprint)!;
  }

  async send(agent: string, input: SendInput): Promise<SendResult> {
    const from = this.address(agent);
    const original = input.inReplyTo === undefined ? undefined : this.store.message(input.inReplyTo);
    const inMailbox = original !== undefined && (original.from === from || (original.to === from && original.state !== "held"));
    if (input.inReplyTo !== undefined && !inMailbox) {
      throw new Error(`no message ${input.inReplyTo} in your mailbox`);
    }
    if (Buffer.byteLength(input.body) > MAX_BODY_BYTES) {
      throw new Error(`body is larger than ${MAX_BODY_BYTES} bytes; send big content as an attachment`);
    }
    if (input.subject.length > 1000 || !singleLine.test(input.subject)) {
      throw new Error("subject must be one line of at most 1000 characters");
    }
    const badPath = input.attachments.find((file) => !isAbsolute(file) || basename(file).length > 255 || !singleLine.test(file));
    if (badPath !== undefined) {
      throw new Error(`attachment "${badPath}" must be an absolute path with a file name of at most 255 characters`);
    }

    const to = await this.resolve(input.to);
    const target = splitAddress(to);
    const local = target.node === this.identity.node;
    if (!local && this.store.peer(target.node) === undefined) {
      throw new Error(`unknown machine "${target.node}"; address it once as agent@host to make contact`);
    }

    const id = newId();
    const thread = original?.thread ?? id;
    const attachments = [];
    for (const file of input.attachments) attachments.push(await this.blobs.addFile(file));
    const state = local ? "delivered" : "queued";
    if (!local) this.store.outgoing(thread, agent, to);
    const message: Message = {
      id,
      thread,
      inReplyTo: original?.id ?? null,
      from,
      fromName: this.store.session(agent)?.name ?? null,
      to,
      subject: input.subject,
      body: input.body,
      attachments,
      created: now(),
      state,
      readAt: null,
      lastError: null,
    };
    this.store.insertMessage(message);

    if (!local) return this.firstAttempt(message);
    this.emit("message", message);
    const online = this.sessions.isLive(target.agent);
    return { id, thread, to, state, online, ...(online ? {} : { note: OFFLINE_NOTE }) };
  }

  private async firstAttempt(message: Message): Promise<SendResult> {
    const { promise, resolve } = Promise.withResolvers<Attempt | undefined>();
    this.attempts.set(message.id, resolve);
    const timer = setTimeout(() => resolve(undefined), FIRST_ATTEMPT_WAIT_MS);
    this.emit("queued", message);
    const attempt = await promise;
    clearTimeout(timer);
    this.attempts.delete(message.id);
    const sent = { id: message.id, thread: message.thread };
    if (attempt === undefined) return { ...sent, to: message.to, state: "queued", note: PENDING_NOTE };
    const { state, to, online, error } = attempt;
    if (state === "delivered") return { ...sent, to, state, online, ...(online ? {} : { note: OFFLINE_NOTE }) };
    if (state === "held_by_receiver") return { ...sent, to, state, note: HELD_NOTE };
    if (state === "failed") return { ...sent, to, state, error };
    return { ...sent, to, state, error, note: RETRY_NOTE };
  }

  settle(id: string, attempt: Attempt): boolean {
    const waiting = this.attempts.get(id);
    this.attempts.delete(id);
    waiting?.(attempt);
    return waiting !== undefined;
  }

  agentsSeenBy(peer: Peer | undefined): AgentSession[] {
    const level = peer === undefined ? "unknown" : this.store.level(peer.fingerprint);
    return peer?.verified && (level === "known" || level === "trusted") ? this.sessions.running() : [];
  }

  async agentsOn(peer: Peer): Promise<RemoteAgents> {
    try {
      const response = await peerRequest(peer, this.identity, "GET", "/hello", { timeoutMs: AGENT_LIST_TIMEOUT_MS });
      if (response.status !== 200) return { unreachable: `HTTP ${response.status}: ${response.body.trim()}` };
      const { agents } = helloAnswer.parse(JSON.parse(response.body));
      return { agents: agents.map((a) => ({ address: `${peer.node}/${a.id}`, name: a.name })) };
    } catch (error) {
      return { unreachable: String(error) };
    }
  }

  receive(peer: Peer, payload: unknown): Delivery {
    const parsed = remoteMessage.safeParse(payload);
    if (!parsed.success) throw new PeerError(400, `invalid message: ${parsed.error.message}`);
    const m = parsed.data;
    const from = splitAddress(m.from);
    const target = splitAddress(m.to);
    if (from.node !== peer.node) throw new PeerError(403, `peer ${peer.node} cannot send as ${m.from}`);
    const level = this.store.level(peer.fingerprint);
    if (level === "blocked") throw new PeerError(403, "this machine is blocked here");
    const agent = target.node === this.identity.node ? this.sessions.resolve(target.agent) : undefined;
    if (agent === undefined) {
      const running = this.agentsSeenBy(peer).map((s) => `${s.name} (${s.id})`);
      throw new PeerError(404, `no agent "${m.to}" is running here${running.length === 0 ? "" : `; running: ${running.join(", ")}`}`);
    }
    if (Buffer.byteLength(m.body) > MAX_BODY_BYTES) throw new PeerError(413, "body too large");
    const autoAccepted =
      (level === "known" || level === "trusted") &&
      this.store.conversation(m.thread, agent, m.from)?.status !== "revoked";
    const allowed = peer.verified && (this.store.isApproved(m.thread, agent, m.from) || autoAccepted);
    if (allowed) {
      const missing = m.attachments.filter((a) => !this.blobs.has(a.sha256));
      if (missing.length > 0) throw new PeerError(409, `missing attachments: ${missing.map((a) => a.sha256).join(", ")}`);
    }

    const message: Message = { ...m, to: this.address(agent), state: allowed ? "delivered" : "held", readAt: null, lastError: null };
    if (this.store.insertMessage(message, peer.fingerprint)) {
      this.store.incoming(m.thread, agent, m.from);
      if (allowed) {
        this.store.approve(m.thread, agent);
        this.emit("message", message);
      } else if (this.store.heldIn(m.thread, message.to).length === 1) {
        this.emit("request", {
          agent,
          thread: m.thread,
          from: m.from,
          node: peer.node,
          fingerprint: peer.fingerprint,
          subject: m.subject,
          held: 1,
          created: m.created,
        });
      }
    }
    const stored = this.store.message(m.id)!;
    return {
      state: stored.state === "held" ? "held" : "delivered",
      to: stored.to,
      online: stored.state === "held" || this.sessions.isLive(splitAddress(stored.to).agent),
    };
  }

  accept(agent: string, thread: string): { peers: string[]; released: number } {
    const address = this.address(agent);
    const requests = this.store.conversationRequests(address).filter((r) => r.thread === thread);
    const senders = [...new Set(requests.map((r) => r.fingerprint))];
    if (senders.length > 1) {
      throw new Error(`thread ${thread} has messages from ${senders.length} different machines; block the wrong one first`);
    }
    for (const fingerprint of senders) this.claimName(fingerprint);
    const accepted = this.store.approve(thread, agent);
    if (accepted.length === 0) throw new Error(`${address} has no conversation with thread id ${thread}`);
    const held = this.store.heldIn(thread, address);
    this.release(held);
    return { peers: accepted.map((c) => c.peer), released: held.length };
  }

  setMachineLevel(node: string, level: MachineLevel, fingerprint?: string): { fingerprint: string; released: number } {
    const candidates = this.store.peersNamed(node);
    if (candidates.length === 0) throw new Error(`agent-bridge does not know machine "${node}"; let it send a message here first`);
    const typed = fingerprint?.replace(/:/g, "").toUpperCase();
    if (typed !== undefined && typed.length < 16) throw new Error("give at least the first 16 characters of the fingerprint");
    const matches = candidates.filter((p) => typed !== undefined && p.fingerprint.replace(/:/g, "").startsWith(typed));
    if (matches.length > 1) throw new Error(`fingerprint ${fingerprint} matches ${matches.length} machines; give more of it`);
    const lowering = level === "unknown" || level === "blocked";
    const machine =
      typed !== undefined
        ? matches[0]
        : (this.store.peer(node) ?? (lowering && candidates.length === 1 ? candidates[0] : undefined));
    if (machine === undefined) {
      throw new Error(
        typed !== undefined
          ? `no machine "${node}" with certificate ${fingerprint} has contacted this one`
          : `"${node}" is not verified yet. Compare the certificate that machine shows in its own agent-bridge peers ` +
              `output with ${candidates.map((p) => p.fingerprint).join(" or ")}, then run the command again with the ` +
              "start of that fingerprint",
      );
    }
    this.workspaces.bump();
    if (level === "unknown") {
      this.store.forgetPeer(machine.fingerprint);
      return { fingerprint: machine.fingerprint, released: 0 };
    }
    if (level === "blocked") {
      this.store.setLevel(machine.fingerprint, "blocked");
      return { fingerprint: machine.fingerprint, released: 0 };
    }
    this.claimName(machine.fingerprint);
    this.store.setLevel(machine.fingerprint, level);
    const held = this.store
      .heldFromMachine(machine.fingerprint)
      .filter((m) => this.store.conversation(m.thread, splitAddress(m.to).agent, m.from)?.status !== "revoked");
    for (const m of held) this.store.approve(m.thread, splitAddress(m.to).agent);
    this.release(held);
    return { fingerprint: machine.fingerprint, released: held.length };
  }

  claimName(fingerprint: string): void {
    const { node } = this.store.peerByFingerprint(fingerprint)!;
    const trustedUnderName = this.store.peer(node);
    if (trustedUnderName !== undefined && trustedUnderName.fingerprint !== fingerprint) {
      throw new Error(`machine name "${node}" already belongs to another certificate; set that machine to unknown first`);
    }
    this.store.verifyPeer(fingerprint);
  }

  private release(held: Message[]): void {
    for (const message of held) {
      this.store.release(message.id);
      this.emit("message", { ...message, state: "delivered" });
    }
    this.emit("queued");
  }

  revoke(agent: string, thread: string): number {
    return this.store.revoke(thread, agent);
  }

  ack(agent: string, ids: string[]): string[] {
    const marked = this.store.markRead(this.address(agent), ids, this.identity.node);
    if (marked.length > 0) this.emit("queued");
    return marked;
  }
}
