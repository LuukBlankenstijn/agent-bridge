import { setTimeout as sleep } from "node:timers/promises";
import {
  boardItems,
  boardLines,
  itemCommand,
  nextWidgetMode,
  type BoardResponse,
  type WidgetMode,
} from "../claude-plugin/hooks/board-view.ts";
import { dataDir, ensureSetup, loadConfig, uiSettings, type Config } from "./config.js";
import { boardCommand, completeCommand, linkSession, pushEvent, readBoard, renderEvent, sendCommand } from "./events.js";
import { ensureDaemon } from "./launch.js";
import { USAGE } from "./usage.js";

interface McpNotification {
  server: string;
  method: string;
  params: unknown;
}

interface Theme {
  fg(color: string, text: string): string;
}

interface Rows {
  render(width: number): readonly string[];
}

interface UiContext {
  select(title: string, options: (string | { label: string; description?: string })[]): Promise<string | undefined>;
  input(title: string, placeholder?: string): Promise<string | undefined>;
  notify(message: string, type?: "info" | "warning" | "error"): void;
  setWidget(key: string, content: ((ui: unknown, theme: Theme) => Rows) | undefined, options?: { placement?: "aboveEditor" }): void;
}

interface SessionContext {
  sessionManager: { getSessionId(): string };
  agent: { kind: "main" | "sub" };
  hasUI: boolean;
  ui: UiContext;
}

interface Completion {
  label: string;
  value: string;
  description: string;
}

interface CustomMessage {
  content: unknown;
}

interface OmpExtensionApi {
  on(event: "mcp_notification", handler: (event: McpNotification) => void): void;
  on(event: "session_start" | "session_switch", handler: (event: unknown, ctx: SessionContext) => Promise<void>): void;
  on(event: "session_shutdown", handler: () => void): void;
  sendMessage(
    message: { customType: string; content: string; display: boolean },
    options?: { deliverAs: "aside" },
  ): void;
  registerMessageRenderer(customType: string, renderer: (message: CustomMessage, options: { expanded: boolean }, theme: Theme) => Rows | undefined): void;
  registerShortcut(shortcut: string, options: { description: string; handler: (ctx: SessionContext) => Promise<void> | void }): void;
  registerCommand(
    name: string,
    command: {
      description: string;
      handler: (args: string, ctx: SessionContext) => Promise<void>;
      getArgumentCompletions?: (prefix: string) => Promise<Completion[] | null>;
    },
  ): void;
}

const client = String(process.pid);
const EVENT_TYPE = "agent-bridge-event";
const WIDGET = "agent-bridge";
const RETRY_MS = 3_000;

async function daemon(): Promise<Config> {
  const dir = dataDir();
  const config = await ensureSetup(dir);
  await ensureDaemon(config, dir);
  return config;
}

function startingUi() {
  try {
    return uiSettings(loadConfig(dataDir()));
  } catch {
    return uiSettings({});
  }
}

function eventSummary(content: string): string {
  const [opening = "", first = ""] = content.split("\n");
  const kind = /kind="([^"]*)"/.exec(opening)?.[1] ?? "event";
  const where = /(?:workspace|from)="([^"]*)"/.exec(opening)?.[1];
  return `⇄ agent-bridge ${kind}${where === undefined ? "" : ` ${where}`}: ${first}`;
}

export default function agentBridge(pi: OmpExtensionApi): void {
  const ui = startingUi();
  let mode: WidgetMode = ui.widget;
  let main: SessionContext | undefined;
  let board: BoardResponse | undefined;
  let session: string | undefined;
  let loop: AbortController | undefined;
  let sub = false;
  const early: string[] = [];
  const deliver = (content: string) =>
    pi.sendMessage({ customType: EVENT_TYPE, content, display: true }, { deliverAs: "aside" });

  const drawWidget = () => {
    if (main === undefined || !main.hasUI) return;
    const shown = board;
    main.ui.setWidget(
      WIDGET,
      shown === undefined || shown.workspaces.length === 0 || mode === "off"
        ? undefined
        : (_ui, theme) => ({
            render: (width) =>
              boardLines(shown.workspaces, mode, width).map((line) => theme.fg(line.startsWith("⇄") ? "accent" : "muted", line)),
          }),
      { placement: "aboveEditor" },
    );
  };

  const follow = async (id: string, signal: AbortSignal) => {
    let since: number | undefined;
    while (!signal.aborted) {
      try {
        board = await readBoard(await ensureSetup(dataDir()), id, since, signal);
        since = board.revision;
        drawWidget();
      } catch {
        if (signal.aborted) return;
        await sleep(RETRY_MS);
        since = undefined;
      }
    }
  };

  const start = async (_event: unknown, ctx: SessionContext) => {
    if (ctx.agent.kind !== "main") {
      sub = true;
      early.length = 0;
      return;
    }
    main = ctx;
    for (const content of early.splice(0)) deliver(content);
    const id = ctx.sessionManager.getSessionId();
    session = id;
    loop?.abort();
    loop = new AbortController();
    void follow(id, loop.signal);
    await daemon()
      .then((config) => linkSession(config, client, id))
      .catch(() => {});
  };
  pi.on("session_start", start);
  pi.on("session_switch", start);
  pi.on("session_shutdown", () => loop?.abort());

  pi.on("mcp_notification", (event) => {
    if (event.method !== "notifications/claude/channel") return;
    const parsed = pushEvent.safeParse(event.params);
    if (!parsed.success || parsed.data.meta.bridge !== "agent-bridge") return;
    if (sub) return;
    if (main === undefined) early.push(renderEvent(parsed.data));
    else deliver(renderEvent(parsed.data));
  });

  pi.registerMessageRenderer(EVENT_TYPE, (message, { expanded }, theme) => {
    if (expanded || typeof message.content !== "string") return undefined;
    const summary = eventSummary(message.content);
    return { render: (width) => [theme.fg("muted", summary.length > width ? `${summary.slice(0, width - 1)}…` : summary)] };
  });

  const command = async (ctx: SessionContext, id: string, text: string) => {
    const result = await daemon()
      .then((config) => boardCommand(config, id, text))
      .catch((error: unknown) => `agent-bridge failed: ${error}`);
    ctx.ui.notify(result);
  };

  const openBoard = async (ctx: SessionContext) => {
    const id = session;
    if (id === undefined || !ctx.hasUI) return;
    const ADD = "+ Add a todo";
    while (true) {
      const current = await daemon()
        .then((config) => readBoard(config, id, undefined))
        .catch(() => undefined);
      if (current === undefined || current.workspaces.length === 0) {
        ctx.ui.notify("This agent is in no workspace.", "warning");
        return;
      }
      const items = boardItems(current.workspaces);
      const labels = items.map((item, i) => `${i + 1}. ${item.kind === "question" ? "?" : item.done ? "☑" : "☐"} ${item.label}`);
      const choice = await ctx.ui.select("Workspace board", [
        ...labels.map((label, i) => ({ label, description: items[i].detail })),
        ADD,
      ]);
      if (choice === undefined) return;
      if (choice === ADD) {
        const workspaces = current.workspaces.map((b) => b.workspace);
        const workspace = workspaces.length === 1 ? workspaces[0] : await ctx.ui.select("Add the todo to", workspaces);
        const text = workspace === undefined ? undefined : await ctx.ui.input(`New todo in ${workspace}`);
        if (text) await command(ctx, id, `todo ${workspace} ${text}`);
        continue;
      }
      const item = items[labels.indexOf(choice)];
      if (item.kind === "question") {
        const answer = await ctx.ui.input(item.label, "your answer");
        if (answer) await command(ctx, id, itemCommand(item, "answer", answer));
        continue;
      }
      const toggle = item.done ? "Reopen" : "Mark done";
      const action = await ctx.ui.select(item.label, [toggle, "Drop", "Back"]);
      if (action === toggle) await command(ctx, id, itemCommand(item, "toggle"));
      if (action === "Drop") await command(ctx, id, itemCommand(item, "drop"));
    }
  };
  const showBoard = (ctx: SessionContext) =>
    openBoard(ctx).catch((error: unknown) => ctx.ui.notify(`agent-bridge failed: ${error}`, "error"));

  pi.registerShortcut(ui.keys.toggle, {
    description: "agent-bridge: cycle the workspace widget (compact, full, off)",
    handler: () => {
      mode = nextWidgetMode(mode);
      drawWidget();
    },
  });
  pi.registerShortcut(ui.keys.board, { description: "agent-bridge: open the workspace board", handler: showBoard });

  pi.registerCommand("bridge-board", {
    description: "agent-bridge: workspace board (todos and questions)",
    handler: (_args, ctx) => showBoard(ctx),
  });

  pi.registerCommand("bridge", {
    description: `agent-bridge: ${USAGE}`,
    async handler(args) {
      const text = await daemon()
        .then((config) => sendCommand(config, client, args))
        .catch((error: unknown) => `agent-bridge failed: ${error}`);
      pi.sendMessage({ customType: "agent-bridge", content: text, display: true });
    },
    async getArgumentCompletions(prefix) {
      const config = await ensureSetup(dataDir());
      const items = await completeCommand(config, client, prefix).catch(() => []);
      return items.length > 0 ? items : null;
    },
  });
}
