import { Plugin } from "@opencode/plugin/tui";
import type { PanelInput } from "@opencode/plugin/tui/context";
import { TextAttributes, type ScrollBoxRenderable } from "@opentui/core";
import { createEffect, createMemo, createSignal, For, onCleanup, Show, type Accessor } from "solid-js";
import { setTimeout as sleep } from "node:timers/promises";
import { dataDir, ensureSetup, loadConfig, uiSettings } from "../dist/src/config.js";
import { boardCommand, readBoard } from "../dist/src/events.js";
import { boardItems, boardLines, clean, itemCommand, nextWidgetMode, widgetMode } from "../dist/claude-plugin/hooks/board-view.js";
import type { Board, BoardItem, BoardResponse, UiSettings, WidgetMode } from "../claude-plugin/hooks/board-view.ts";

const RETRY_MS = 3_000;
const BOARD_PANEL = "agent-bridge.board";
const BOARD_HINT = "↑↓ move · enter tick off or answer · d drop · a add a todo · esc close";

interface Row {
  text: string;
  indent: number;
  tone: "heading" | "base" | "muted";
  item?: number;
}

function boardRows(boards: Board[], items: BoardItem[]): Row[] {
  const rows: Row[] = [];
  const add = (text: string, indent: number, tone: Row["tone"], item?: number) => rows.push({ text, indent, tone, item });
  for (const board of boards) {
    const own = items.flatMap((item, index) => (item.workspace === board.workspace ? [{ item, index }] : []));
    if (rows.length > 0) add("", 0, "base");
    add(clean(`⇄ ${board.workspace} · desk ${board.desk.name ?? board.desk.address}`), 0, "heading");
    if (board.overview !== null) {
      add("Overview", 1, "heading");
      add(clean(board.overview), 3, "base");
    }
    const questions = own.filter(({ item }) => item.kind === "question");
    if (questions.length > 0) {
      add("Questions for you", 1, "heading");
      for (const { item, index } of questions) {
        add(`? ${item.label}`, 3, "base", index);
        for (const line of item.detail.split("\n").filter((line) => line.trim() !== "")) add(line, 5, "muted");
      }
    }
    if (board.statuses.length > 0) {
      add("Agents", 1, "heading");
      for (const status of board.statuses) {
        const text = clean(status.text);
        add(clean(`${status.name ?? status.address}: ${status.trust === "untrusted" ? `(untrusted) ${text}` : text}`), 3, "base");
      }
    }
    const todos = own.filter(({ item }) => item.kind === "todo");
    add(`Todos (${board.todos.open.length} open, ${board.todos.done} done)`, 1, "heading");
    if (todos.length === 0) add("nothing yet", 3, "muted");
    for (const { item, index } of todos) add(`${item.done ? "☑" : "☐"} ${item.label}`, 3, item.done ? "muted" : "base", index);
  }
  return rows;
}

interface Watcher {
  board: Accessor<BoardResponse | undefined>;
  users: number;
  controller: AbortController;
}

export default Plugin.define({
  id: "agent-bridge.tui",
  async setup(context) {
    const dir = dataDir();
    const [ui, setUi] = createSignal<UiSettings>(uiSettings(await ensureSetup(dir)), {
      equals: (a, b) => JSON.stringify(a) === JSON.stringify(b),
    });
    const [modes, setModes] = createSignal<Record<string, WidgetMode>>({});
    const watchers = new Map<string, Watcher>();

    const poll = async (session: string, set: (response: BoardResponse) => void, signal: AbortSignal) => {
      let since: number | undefined;
      while (!signal.aborted) {
        try {
          const response = await readBoard(loadConfig(dir), session, since, signal);
          since = response.revision;
          set(response);
          setUi(response.ui);
        } catch {
          await sleep(RETRY_MS, undefined, { signal }).catch(() => {});
        }
      }
    };

    const watch = (session: string) => {
      let watcher = watchers.get(session);
      if (watcher === undefined) {
        const [board, setBoard] = createSignal<BoardResponse>();
        const created: Watcher = { board, users: 0, controller: new AbortController() };
        watchers.set(session, created);
        void poll(session, (response) => setBoard(() => response), created.controller.signal);
        watcher = created;
      }
      const active = watcher;
      active.users++;
      return {
        board: active.board,
        release: () => {
          if (--active.users > 0) return;
          active.controller.abort();
          watchers.delete(session);
        },
      };
    };

    const modeOf = (session: string): WidgetMode => {
      const response = watchers.get(session)?.board();
      return response === undefined ? (modes()[session] ?? "off") : widgetMode(response, modes()[session]);
    };

    const currentSession = (): string | undefined => {
      const route = context.ui.router.current();
      if (route.type === "session") return route.sessionID;
      context.ui.toast.show({ title: "agent-bridge", message: "Open a session first.", variant: "warning" });
      return undefined;
    };

    const run = async (session: string, text: string) => {
      try {
        const result = await boardCommand(loadConfig(dir), session, text);
        context.ui.toast.show({ title: "agent-bridge", message: result, variant: "success" });
      } catch (error) {
        context.ui.toast.show({ title: "agent-bridge", message: String(error), variant: "error" });
      }
    };

    const toggleWidget = () => {
      const session = currentSession();
      if (session === undefined) return;
      const mode = nextWidgetMode(modeOf(session));
      setModes({ ...modes(), [session]: mode });
      context.ui.toast.show({ title: "agent-bridge", message: `Widget: ${mode}`, variant: "info", duration: 1500 });
    };

    const addTodo = async (session: string, boards: Board[]) => {
      const workspace =
        boards.length === 1
          ? boards[0].workspace
          : await context.ui.dialog.select({
              title: "Add a todo to",
              options: boards.map((board) => ({ title: board.workspace, value: board.workspace })),
            });
      if (workspace === undefined) return;
      const text = await context.ui.dialog.prompt({ title: `New todo in ${workspace}` });
      if (text?.trim()) await run(session, `todo ${workspace} ${text.trim()}`);
    };

    const answer = async (session: string, item: BoardItem) => {
      const text = await context.ui.dialog.prompt({
        title: `Answer (${item.workspace})`,
        description: item.detail === "" ? item.label : `${item.label}\n\n${item.detail}`,
      });
      if (text?.trim()) await run(session, itemCommand(item, "answer", text.trim()));
    };

    const BoardPanel = (props: { panel: PanelInput }) => {
      const session = props.panel.sessionID;
      const watched = watch(session);
      onCleanup(watched.release);
      const boards = () => watched.board()?.workspaces ?? [];
      const items = createMemo(() => boardItems(boards()));
      const rows = createMemo(() => boardRows(boards(), items()));
      const [cursor, setCursor] = createSignal<{ item?: BoardItem; index: number }>({ index: 0 });
      const at = createMemo(() => {
        const { item: chosen, index } = cursor();
        const found = items().findIndex(
          (item) => item.kind === chosen?.kind && item.workspace === chosen.workspace && item.id === chosen.id,
        );
        return found !== -1 ? found : Math.max(0, Math.min(index, items().length - 1));
      });
      let scroll: ScrollBoxRenderable | undefined;
      createEffect(() => {
        const index = at();
        if (items().length > 0) scroll?.scrollChildIntoView(`agent-bridge-item-${index}`);
      });
      const move = (by: number) => {
        const index = Math.max(0, Math.min(items().length - 1, at() + by));
        const item = items()[index];
        if (item !== undefined) setCursor({ item, index });
      };
      const confirm = () => {
        const item = items()[at()];
        if (item === undefined) return;
        void (item.kind === "question" ? answer(session, item) : run(session, itemCommand(item, "toggle")));
      };
      const drop = () => {
        const item = items()[at()];
        if (item?.kind === "todo") void run(session, itemCommand(item, "drop"));
      };
      context.keymap.layer(() => ({
        commands: [
          { bind: "up,k", title: "Previous board item", group: "agent-bridge", run: () => move(-1) },
          { bind: "down,j", title: "Next board item", group: "agent-bridge", run: () => move(1) },
          { bind: "return,space", title: "Tick off the todo or answer the question", group: "agent-bridge", run: confirm },
          { bind: "d", title: "Drop the todo", group: "agent-bridge", run: drop },
          { bind: "a", title: "Add a todo", group: "agent-bridge", run: () => void addTodo(session, boards()) },
          { bind: "escape", title: "Close the board", group: "agent-bridge", run: () => props.panel.close() },
        ],
      }));
      const fg = (row: Row) =>
        row.item === at()
          ? context.theme.text.action.primary.focused
          : row.tone === "muted"
            ? context.theme.text.muted
            : context.theme.text.base;
      return (
        <box flexDirection="column" flexGrow={1} minHeight={0} paddingLeft={1} paddingRight={1}>
          <text flexShrink={0} wrapMode="none" attributes={TextAttributes.BOLD} fg={context.theme.text.base}>
            {`agent-bridge board · ${watched.board()?.agent.name ?? session}`}
          </text>
          <scrollbox ref={(element: ScrollBoxRenderable) => (scroll = element)} flexGrow={1} minHeight={0} paddingTop={1}>
            <Show
              when={watched.board() !== undefined}
              fallback={<text fg={context.theme.text.muted}>Loading the board…</text>}
            >
              <Show when={boards().length > 0} fallback={<text fg={context.theme.text.muted}>This agent is in no workspace.</text>}>
                <For each={rows()}>
                  {(row) => (
                    <box
                      id={row.item === undefined ? undefined : `agent-bridge-item-${row.item}`}
                      flexDirection="row"
                      flexShrink={0}
                      paddingLeft={Math.max(0, row.indent - 2)}
                      backgroundColor={row.item === at() ? context.theme.background.action.primary.focused : undefined}
                    >
                      <text flexShrink={0} width={Math.min(2, row.indent)} fg={fg(row)}>
                        {row.item === at() ? "❯" : ""}
                      </text>
                      <text
                        flexGrow={1}
                        minWidth={0}
                        wrapMode="word"
                        fg={fg(row)}
                        attributes={row.tone === "heading" ? TextAttributes.BOLD : TextAttributes.NONE}
                      >
                        {row.text}
                      </text>
                    </box>
                  )}
                </For>
              </Show>
            </Show>
          </scrollbox>
          <text flexShrink={0} wrapMode="none" fg={context.theme.text.muted}>
            {BOARD_HINT}
          </text>
        </box>
      );
    };

    const openBoard = async () => {
      const session = currentSession();
      if (session === undefined) return;
      const open = context.ui.panel.current();
      if (open?.name === BOARD_PANEL && open.sessionID === session) {
        context.ui.panel.close();
        return;
      }
      let response: BoardResponse;
      try {
        response = await readBoard(loadConfig(dir), session, undefined);
      } catch (error) {
        context.ui.toast.show({ title: "agent-bridge", message: String(error), variant: "error" });
        return;
      }
      if (response.workspaces.length === 0) {
        context.ui.toast.show({ title: "agent-bridge", message: "This agent is in no workspace.", variant: "info" });
        return;
      }
      context.ui.panel.open(BOARD_PANEL, { presentation: "fullscreen" });
    };

    const Widget = (props: { sessionID: string }) => {
      const board = createMemo(() => {
        const watched = watch(props.sessionID);
        onCleanup(watched.release);
        return watched.board;
      });
      const [width, setWidth] = createSignal(context.renderer.width);
      const lines = createMemo(() => {
        const response = board()();
        return response === undefined ? [] : boardLines(response.workspaces, modeOf(props.sessionID), width());
      });
      return (
        <box
          flexDirection="column"
          onSizeChange={function (this: { width: number }) {
            if (this.width > 0) setWidth(this.width);
          }}
        >
          <For each={lines()}>
            {(line) => (
              <text wrapMode="none" fg={line.startsWith(" ") ? context.theme.text.muted : context.theme.text.base}>
                {line}
              </text>
            )}
          </For>
        </box>
      );
    };

    context.ui.slot({ append: "session.composer.top", render: (input) => <Widget sessionID={input.sessionID} /> });
    context.ui.slot({
      append: "session.panel",
      render: (panel) => (
        <Show when={panel.name === BOARD_PANEL}>
          <BoardPanel panel={panel} />
        </Show>
      ),
    });

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "agent-bridge.widget",
          title: "Cycle workspace widget",
          group: "agent-bridge",
          bind: ui().keys.toggle,
          palette: true,
          slash: { name: "bridge-widget" },
          run: toggleWidget,
        },
        {
          id: "agent-bridge.board",
          title: "Workspace board",
          group: "agent-bridge",
          bind: ui().keys.board,
          palette: true,
          slash: { name: "bridge-board" },
          run: () => void openBoard(),
        },
      ],
    }));

    return () => {
      for (const watcher of watchers.values()) watcher.controller.abort();
      watchers.clear();
    };
  },
});
