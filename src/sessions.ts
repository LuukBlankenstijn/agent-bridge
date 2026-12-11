import { randomBytes } from "node:crypto";
import type { Bridge } from "./bridge.js";
import { assertName } from "./config.js";
import type { Claim } from "./events.js";
import type { AgentSession } from "./store.js";

const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const DEFAULT_RENAME_HINT_HOURS = 2;
const STARTING_NAME_HINT_MS = 15 * 60_000;
const DEFAULT_MAILBOX_DAYS = 7;

function newAgentId(): string {
  return [...randomBytes(6)].map((byte) => ID_ALPHABET[byte % ID_ALPHABET.length]).join("");
}

function suffixed(base: string, id: string): string {
  return `${base.slice(0, 59)}-${id.slice(0, 4)}`;
}

export interface Live {
  id: string;
  client: string;
  streams: number;
  claim: Claim;
}

export interface IdentityEvent {
  client: string;
  id: string;
  name: string;
  previous: string;
}

export class Sessions {
  private readonly live = new Map<string, Live>();
  private readonly links = new Map<string, string>();
  private readonly aliases = new Map<string, string>();
  private readonly hinted = new Map<string, number>();

  constructor(private readonly bridge: Bridge) {}

  private get store() {
    return this.bridge.store;
  }

  open(client: string, claim: Claim): Live {
    const existing = this.live.get(client);
    if (existing !== undefined) {
      existing.streams++;
      return existing;
    }
    const linked = this.links.get(client);
    const stored = linked === undefined ? undefined : this.store.sessionByClient(linked);
    const resumed = claim.resume === undefined ? undefined : (this.store.session(claim.resume)?.mergedInto ?? claim.resume);
    const wanted = stored?.id ?? resumed;
    const id = wanted !== undefined && !this.isLive(wanted) ? wanted : newAgentId();
    const session =
      this.store.session(id) ??
      this.store.createSession(id, this.startingName(claim, id), claim.folder, stored === undefined ? (linked ?? null) : null);
    const live = { id: session.id, client, streams: 1, claim };
    this.live.set(client, live);
    this.keepNameUnique(session);
    this.store.touchSession(session.id);
    return live;
  }

  close(live: Live): void {
    if (this.live.get(live.client) !== live) return;
    live.streams--;
    if (live.streams > 0) return;
    this.live.delete(live.client);
    this.links.delete(live.client);
    for (const [clientSession, client] of this.aliases) if (client === live.client) this.aliases.delete(clientSession);
    this.store.touchSession(live.id);
  }

  endAll(): void {
    for (const live of this.live.values()) this.store.touchSession(live.id);
    this.live.clear();
    this.links.clear();
  }

  current(client: string): Live | undefined {
    return this.live.get(client);
  }

  isLive(id: string): boolean {
    return [...this.live.values()].some((live) => live.id === id);
  }

  running(): AgentSession[] {
    return [...this.live.values()]
      .map((live) => this.store.session(live.id))
      .filter((session) => session !== undefined)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  alias(client: string, clientSession: string): void {
    this.aliases.set(clientSession, client);
  }

  byClientSession(clientSession: string): string | undefined {
    const stored = this.store.sessionByClient(clientSession);
    if (stored !== undefined) return this.resolve(stored.id);
    const client = this.aliases.get(clientSession);
    return client === undefined ? undefined : this.live.get(client)?.id;
  }

  link(client: string, clientSession: string): IdentityEvent | undefined {
    this.links.set(client, clientSession);
    const live = this.live.get(client);
    if (live === undefined) return undefined;
    const current = this.store.session(live.id)!;
    if (current.clientSession === clientSession) return undefined;
    const stored = this.store.sessionByClient(clientSession);
    if (stored === undefined && current.clientSession === null) {
      this.store.setClientSession(live.id, clientSession);
      return undefined;
    }
    if (stored === undefined) {
      const id = newAgentId();
      const fresh = this.store.createSession(id, this.startingName(live.claim, id), live.claim.folder, clientSession);
      return this.rebind(live, fresh, false);
    }
    if (this.isLive(stored.id)) return undefined;
    return this.rebind(live, stored, current.clientSession === null);
  }

  private rebind(live: Live, target: AgentSession, mergePrevious: boolean): IdentityEvent {
    const previous = live.id;
    if (mergePrevious) this.store.mergeAgent(previous, target.id, this.bridge.identity.node);
    else this.store.touchSession(previous);
    live.id = target.id;
    this.keepNameUnique(target);
    this.store.touchSession(target.id);
    const event: IdentityEvent = { client: live.client, id: target.id, name: this.store.session(target.id)!.name, previous };
    this.bridge.emit("identity", event);
    this.bridge.workspaces.bump();
    return event;
  }

  rename(id: string, name: string): void {
    assertName("agent", name);
    const holder = this.running().find((s) => s.name === name && s.id !== id);
    if (holder !== undefined) throw new Error(`the name "${name}" is taken by ${this.bridge.address(holder.id)}`);
    if (name !== id && this.store.session(name) !== undefined) throw new Error(`"${name}" is the id of another agent`);
    this.store.rename(id, name, true);
    this.hinted.delete(id);
    this.bridge.workspaces.bump();
  }

  resolve(nameOrId: string): string | undefined {
    const running = this.running().find((s) => s.name === nameOrId);
    if (running !== undefined) return running.id;
    const session = this.store.session(nameOrId);
    return session?.mergedInto ? this.store.session(session.mergedInto)?.id : session?.id;
  }

  renameHint(id: string): string | undefined {
    const session = this.store.session(id);
    if (session === undefined) return undefined;
    const named = session.namedAt !== null;
    const period = named ? (this.bridge.config().renameHintHours ?? DEFAULT_RENAME_HINT_HOURS) * 3600_000 : STARTING_NAME_HINT_MS;
    const now = Date.now();
    const namedAt = session.namedAt === null ? 0 : Date.parse(session.namedAt);
    if (now - namedAt < period || now - (this.hinted.get(id) ?? 0) < period) return undefined;
    this.hinted.set(id, now);
    const starting = named ? "" : " (the name you started with)";
    return `Your agent-bridge name is "${session.name}"${starting}. If it no longer says what you are working on, change it with rename.`;
  }

  expire(): void {
    for (const live of this.live.values()) this.store.touchSession(live.id);
    const days = this.bridge.config().mailboxDays ?? DEFAULT_MAILBOX_DAYS;
    const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
    let receipts = false;
    for (const session of this.store.staleSessions(cutoff)) {
      if (this.isLive(session.id)) continue;
      const joined = this.store.db.prepare("SELECT workspace, host FROM ws_remote WHERE agent = ?").all(session.id);
      for (const row of joined) {
        void this.bridge.workspaces.leave(session.id, `${String(row.workspace)}@${String(row.host)}`).catch(() => {});
      }
      for (const message of this.store.deleteSession(session.id, this.bridge.address(session.id))) {
        if (this.bridge.isRemote(message)) receipts = true;
        else this.bridge.emit("undelivered", { message, problem: "expired" });
      }
    }
    if (receipts) this.bridge.emit("queued");
    this.bridge.workspaces.bump();
  }

  private startingName(claim: Claim, id: string): string {
    if (claim.name === undefined) return suffixed(claim.folder, id);
    const taken = this.running().some((s) => s.name === claim.name) || this.store.session(claim.name) !== undefined;
    return taken ? suffixed(claim.name, id) : claim.name;
  }

  private keepNameUnique(session: AgentSession): void {
    if (this.running().some((s) => s.name === session.name && s.id !== session.id)) {
      this.store.rename(session.id, suffixed(session.name, session.id), false);
    }
  }
}
