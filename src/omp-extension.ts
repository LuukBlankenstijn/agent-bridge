import { setTimeout as sleep } from "node:timers/promises";
import {
  boardLines,
  itemCommand,
  nextWidgetMode,
  type BoardItem,
  type BoardResponse,
  widgetMode,
  type WidgetMode,
} from "../claude-plugin/hooks/board-view.ts";
import { dataDir, ensureSetup, loadConfig, uiSettings, type Config } from "./config.js";
import { boardCommand, completeCommand, linkSession, pushEvent, readBoard, renderEvent, sendCommand } from "./events.js";
import { ensureDaemon } from "./launch.js";
import { boardPage, itemKey, PAGE_HINT, paint, type PageTheme } from "./omp-board.js";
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

interface OverlayHost {
  requestRender(): void;
  size(): { columns: number; rows: number };
}

type BoardAction = { kind: "answer"; item: BoardItem } | { kind: "add" } | undefined;

interface UiContext {
  select(title: string, options: (string | { label: string; description?: string })[]): Promise<string | undefined>;
  input(title: string, placeholder?: string): Promise<string | undefined>;
  notify(message: string, type?: "info" | "warning" | "error"): void;
  setWidget(key: string, content: ((ui: unknown, theme: Theme) => Rows) | undefined, options?: { placement?: "aboveEditor" }): void;
  custom<T>(
    factory: (host: OverlayHost, theme: PageTheme, keys: unknown, done: (result: T) => void) => Rows & { handleInput(data: string): void },
    options: { overlay: true },
  ): Promise<T>;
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
const KEYS = {
  up: ["\x1b[A", "\x1bOA", "k"],
  down: ["\x1b[B", "\x1bOB", "j"],
  confirm: ["\r", "\n", " ", "\x1b[13u"],
  close: ["\x1b", "\x1b[27u", "q"],
};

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
  let chosen: WidgetMode | undefined;
  let main: SessionContext | undefined;
  let board: BoardResponse | undefined;
  let session: string | undefined;
  let loop: AbortController | undefined;
  let sub = false;
  let repaintBoard: (() => void) | undefined;
  const early: string[] = [];
  const deliver = (content: string) =>
    pi.sendMessage({ customType: EVENT_TYPE, content, display: true }, { deliverAs: "aside" });

  const drawWidget = () => {
    if (main === undefined || !main.hasUI) return;
    const shown = board;
    const mode = shown === undefined ? "off" : widgetMode(shown, chosen);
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
        repaintBoard?.();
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

  const run = (id: string, text: string) =>
    daemon()
      .then((config) => boardCommand(config, id, text))
      .catch((error: unknown) => `agent-bridge failed: ${error}`);

  const boardView = (id: string) => (host: OverlayHost, theme: PageTheme, _keys: unknown, done: (action: BoardAction) => void) => {
    let selected: string | undefined;
    let note = "";
    let top = 0;
    const current = () => boardPage(board?.workspaces ?? [], host.size().columns - 2);
    const index = (items: BoardItem[]) => Math.max(0, items.findIndex((item) => itemKey(item) === selected));
    const act = (text: string) => {
      note = "…";
      host.requestRender();
      void run(id, text).then((result) => {
        note = result;
        host.requestRender();
      });
    };
    repaintBoard = () => host.requestRender();
    return {
      render(width: number): readonly string[] {
        const { lines, items } = current();
        const at = index(items);
        selected = items[at] === undefined ? undefined : itemKey(items[at]);
        const height = Math.max(8, host.size().rows - 4);
        const body = height - 4;
        const line = lines.findIndex((l) => l.item === at);
        if (line !== -1 && line < top) top = line;
        if (line !== -1 && line >= top + body) top = line - body + 1;
        top = Math.max(0, Math.min(top, lines.length - body));
        const shown = paint(lines.slice(top, top + body), items.length === 0 ? -1 : at, theme);
        const rule = (label: string) => theme.fg("border", `── ${label} ${"─".repeat(Math.max(0, width - label.length - 4))}`.slice(0, width));
        return [
          rule("agent-bridge board"),
          ...shown,
          ...Array.from({ length: body - shown.length }, () => ""),
          theme.fg("muted", ` ${note === "" ? PAGE_HINT : note}`.slice(0, width)),
          rule(lines.length > body ? `${top + 1}-${Math.min(lines.length, top + body)} of ${lines.length}` : ""),
        ];
      },
      handleInput(data: string) {
        const { items } = current();
        const at = index(items);
        const item = items[at];
        const move = (by: number) => {
          const next = items[Math.max(0, Math.min(items.length - 1, at + by))];
          if (next !== undefined) selected = itemKey(next);
          note = "";
          host.requestRender();
        };
        if (KEYS.up.includes(data)) move(-1);
        else if (KEYS.down.includes(data)) move(1);
        else if (KEYS.close.includes(data)) done(undefined);
        else if (data === "a") done({ kind: "add" });
        else if (item === undefined) return;
        else if (KEYS.confirm.includes(data) && item.kind === "question") done({ kind: "answer", item });
        else if (KEYS.confirm.includes(data)) act(itemCommand(item, "toggle"));
        else if (data === "d" && item.kind === "todo") act(itemCommand(item, "drop"));
      },
      dispose() {
        repaintBoard = undefined;
      },
    };
  };

  const openBoard = async (ctx: SessionContext) => {
    const id = session;
    if (id === undefined || !ctx.hasUI) return;
    if (board === undefined) {
      const fetched = await daemon()
        .then((config) => readBoard(config, id, undefined))
        .catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
      if (typeof fetched === "string") {
        ctx.ui.notify(fetched, "warning");
        return;
      }
      board = fetched;
    }
    if (board.workspaces.length === 0) {
      ctx.ui.notify("This agent is in no workspace.", "warning");
      return;
    }
    while (true) {
      const action = await ctx.ui.custom(boardView(id), { overlay: true });
      if (action === undefined) return;
      if (action.kind === "answer") {
        const answer = await ctx.ui.input(action.item.label, "your answer");
        if (answer) ctx.ui.notify(await run(id, itemCommand(action.item, "answer", answer)));
        continue;
      }
      const workspaces = board?.workspaces.map((b) => b.workspace) ?? [];
      const workspace = workspaces.length === 1 ? workspaces[0] : await ctx.ui.select("Add the todo to", workspaces);
      const text = workspace === undefined ? undefined : await ctx.ui.input(`New todo in ${workspace}`);
      if (text) ctx.ui.notify(await run(id, `todo ${workspace} ${text}`));
    }
  };
  const showBoard = (ctx: SessionContext) =>
    openBoard(ctx).catch((error: unknown) => ctx.ui.notify(`agent-bridge failed: ${error}`, "error"));

  pi.registerShortcut(ui.keys.toggle, {
    description: "agent-bridge: cycle the workspace widget (compact, full, off)",
    handler: () => {
      chosen = nextWidgetMode(board === undefined ? ui.widget : widgetMode(board, chosen));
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
