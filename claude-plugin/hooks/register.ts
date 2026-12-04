import type { EngineInterface, Register } from "claude-code";
import {
  boardItems,
  clean,
  boardLines,
  itemCommand,
  nextWidgetMode,
  widgetMode,
  type BoardItem,
  type BoardResponse,
  type WidgetMode,
} from "./board-view.js";

interface Daemon {
  base: string;
  headers: Record<string, string>;
}

const PANE = "agent-bridge-board";
const RETRY_MS = 3000;

let claudePid: string | undefined;
let daemon: Daemon | undefined;
let board: BoardResponse | undefined;
let mode: WidgetMode | undefined;
let status = "connecting to agent-bridge…";
let generation = 0;

async function configPath($: EngineInterface): Promise<string | undefined> {
  const home = await $.env.get("AGENT_BRIDGE_HOME");
  if (home) return `${home}/identity/config.json`;
  const appData = await $.env.get("APPDATA");
  if (appData) return `${appData}/agent-bridge/identity/config.json`;
  const xdg = await $.env.get("XDG_DATA_HOME");
  if (xdg) return `${xdg}/agent-bridge/identity/config.json`;
  const user = await $.env.get("HOME");
  return user ? `${user}/.local/share/agent-bridge/identity/config.json` : undefined;
}

function parseConfig(text: string): { mcpPort: number; adminToken: string } {
  const config: unknown = JSON.parse(text);
  if (
    typeof config !== "object" ||
    config === null ||
    !("mcpPort" in config) ||
    typeof config.mcpPort !== "number" ||
    !("adminToken" in config) ||
    typeof config.adminToken !== "string"
  ) {
    throw new Error("agent-bridge's config.json has no mcpPort or adminToken");
  }
  return { mcpPort: config.mcpPort, adminToken: config.adminToken };
}

function commandText(body: string): string {
  const reply: unknown = JSON.parse(body);
  return typeof reply === "object" && reply !== null && "text" in reply && typeof reply.text === "string" ? reply.text : body;
}

async function connect($: EngineInterface): Promise<Daemon> {
  if (daemon !== undefined) return daemon;
  const path = await configPath($);
  if (path === undefined) throw new Error("no home directory to find agent-bridge in");
  const config = parseConfig(await $.fs.read(path));
  daemon = {
    base: `http://127.0.0.1:${config.mcpPort}`,
    headers: { authorization: `Bearer ${config.adminToken}`, "x-agent-bridge-client": claudePid ?? "" },
  };
  return daemon;
}

function show($: EngineInterface, next: string): void {
  if (next === status) return;
  status = next;
  $.ui.invalidate("ui.render");
}

async function poll($: EngineInterface, chain: number): Promise<void> {
  if (chain !== generation) return;
  let delay = RETRY_MS;
  try {
    const { base, headers } = await connect($);
    const since = board === undefined ? "" : `?since=${board.revision}`;
    const response = await $.http.fetch(`${base}/board${since}`, { headers });
    if (response.status === 409) {
      show($, "waiting for this session's agent-bridge agent (it starts with the agent-bridge MCP server)");
    } else if (!response.ok) {
      daemon = undefined;
      show($, `agent-bridge refused the board: ${response.text.trim() || `HTTP ${response.status}`}`);
    } else {
      const fresh = JSON.parse(response.text) as BoardResponse;
      delay = 1;
      board = fresh;
      status = "";
      $.ui.invalidate("ui.render");
    }
  } catch (error) {
    daemon = undefined;
    show($, `agent-bridge is not reachable: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    if (chain === generation) $.clock.after(delay, () => void poll($, chain));
  }
}

async function run($: EngineInterface, text: string): Promise<void> {
  try {
    const { base, headers } = await connect($);
    const response = await $.http.fetch(`${base}/command`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ text }),
    });
    $.ui.toast(response.ok ? commandText(response.text) : `agent-bridge refused: ${response.text.trim() || `HTTP ${response.status}`}`);
  } catch (error) {
    daemon = undefined;
    $.ui.toast(`agent-bridge is not reachable: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function todoLabel(item: BoardItem): string {
  return `${item.done ? "☑" : "☐"} ${item.label}`;
}

export const register: Register = (on) => {
  on("session.start", async ($, e, next) => {
    try {
      claudePid = (await $.process.hookEnv()).CLAUDE_PID;
    } catch {
      claudePid = undefined;
    }
    if (claudePid === undefined) status = "agent-bridge needs Claude Code's process id, which this app does not give";
    else {
      generation += 1;
      const chain = generation;
      $.clock.after(1, () => void poll($, chain));
    }
    await $.command.register({
      name: "bridge-board",
      description: "agent-bridge: open the workspace board (todos and questions)",
      immediate: true,
    });
    await $.command.register({
      name: "bridge-widget",
      description: "agent-bridge: cycle the workspace widget (compact, full, off)",
      immediate: true,
    });
    return next(e);
  });

  on("command.run", { command: "bridge-board" }, async ($) => {
    await $.ui.open({ id: PANE, title: "agent-bridge board", focus: true, closeOnEscape: true, rows: 40, columns: 100 });
    return {};
  });

  on("command.run", { command: "bridge-widget" }, async ($) => {
    mode = nextWidgetMode(board === undefined ? (mode ?? "off") : widgetMode(board, mode));
    $.ui.invalidate("ui.render");
    $.ui.toast(`agent-bridge widget: ${mode}`);
    return {};
  });

  on("ui.render", { component: "AbovePrompt" }, async ($, e, next) => {
    if (board === undefined || e.props.hasSurvey) return next(e);
    const lines = boardLines(board.workspaces, widgetMode(board, mode), e.props.bodyColumns);
    if (lines.length === 0) return next(e);
    const { Box, Text } = $.ui.resolve(e);
    return Box({
      flexDirection: "column",
      children: lines.map((line) =>
        line.startsWith("⇄") ? Text({ bold: true, wrap: "truncate", children: [line] }) : Text({ dimColor: true, wrap: "truncate", children: [line] }),
      ),
    });
  });

  on("ui.render", { component: "Pane" }, async ($, e, next) => {
    if (e.requestId !== PANE) return next(e);
    const { Box, Text, Button, Input } = $.ui.resolve(e);
    const shown = board;
    const footer = Button({
      key: "widget",
      label: `widget ${shown === undefined ? "off" : widgetMode(shown, mode)}`,
      hotkey: "w",
      plain: true,
      dimColor: true,
      onPress: () => {
        mode = nextWidgetMode(shown === undefined ? (mode ?? "off") : widgetMode(shown, mode));
        $.ui.invalidate("ui.render");
      },
    });
    if (shown === undefined || shown.workspaces.length === 0) {
      const message = shown === undefined ? status : `${shown.agent.name} is in no workspace yet.`;
      return Box({ flexDirection: "column", children: [Text({ dimColor: true, children: [message] }), footer] });
    }
    const items = boardItems(shown.workspaces);
    let hotkey = 0;
    const sections = shown.workspaces.map((workspace) => {
      const mine = items.filter((item) => item.workspace === workspace.workspace);
      const questions = mine.filter((item) => item.kind === "question");
      const todos = mine.filter((item) => item.kind === "todo");
      return Box({
        key: `ws:${workspace.workspace}`,
        flexDirection: "column",
        marginBottom: 1,
        children: [
          Text({ bold: true, children: [clean(`⇄ ${workspace.workspace} · desk ${workspace.desk.name ?? workspace.desk.address}`)] }),
          ...(workspace.overview === null ? [] : [Text({ bold: true, children: ["Overview"] }), Text({ children: [clean(workspace.overview)] })]),
          ...(questions.length === 0 ? [] : [Text({ bold: true, children: ["Questions for you"] })]),
          ...questions.flatMap((item) => [
            Text({ color: "warning", children: [`? ${item.label}`] }),
            ...(item.detail === "" ? [] : [Text({ dimColor: true, children: [item.detail] })]),
            Input({
              key: `answer:${item.id}`,
              label: "Answer",
              placeholder: "type the answer, Enter sends it",
              value: "",
              submitLabel: "answer",
              onSubmit: (value) => {
                if (value.trim() !== "") return run($, itemCommand(item, "answer", value.trim()));
              },
            }),
          ]),
          ...(workspace.statuses.length === 0 ? [] : [Text({ bold: true, children: ["Agents"] })]),
          ...workspace.statuses.map((agentStatus) =>
            Text({
              dimColor: true,
              children: [clean(`${agentStatus.name ?? agentStatus.address}: ${agentStatus.trust === "untrusted" ? "(untrusted) " : ""}${agentStatus.text}`)],
            }),
          ),
          Text({ bold: true, children: [`Todos (${workspace.todos.open.length} open, ${workspace.todos.done} done)`] }),
          ...todos.map((item) => {
            hotkey += 1;
            return Box({
              key: `todo:${item.workspace}:${item.id}`,
              flexDirection: "row",
              columnGap: 2,
              children: [
                Button({
                  key: `toggle:${item.workspace}:${item.id}`,
                  label: todoLabel(item),
                  ...(hotkey <= 9 ? { hotkey: String(hotkey) } : {}),
                  plain: true,
                  dimColor: item.done,
                  onPress: () => run($, itemCommand(item, "toggle")),
                }),
                Text({ dimColor: true, wrap: "truncate", children: [item.detail] }),
                Button({
                  key: `drop:${item.workspace}:${item.id}`,
                  label: "drop",
                  plain: true,
                  dimColor: true,
                  onPress: () => run($, itemCommand(item, "drop")),
                }),
              ],
            });
          }),
          Input({
            key: `todo:${workspace.workspace}`,
            label: "New todo",
            placeholder: "type a todo, Enter adds it",
            value: "",
            submitLabel: "add",
            onSubmit: (value) => {
              if (value.trim() !== "") return run($, `todo ${workspace.workspace} ${value.trim()}`);
            },
          }),
        ],
      });
    });
    return Box({ flexDirection: "column", children: [...sections, footer] });
  });
};
