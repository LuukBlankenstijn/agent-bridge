import { Plugin } from "@opencode/plugin/tui";
import { createMemo, createSignal, For, onCleanup, type Accessor } from "solid-js";
import { setTimeout as sleep } from "node:timers/promises";
import { dataDir, ensureSetup, loadConfig, uiSettings } from "../dist/src/config.js";
import { boardCommand, readBoard } from "../dist/src/events.js";
import { boardItems, boardLines, itemCommand, nextWidgetMode } from "../dist/claude-plugin/hooks/board-view.js";
import type { BoardItem, BoardResponse, UiSettings, WidgetMode } from "../claude-plugin/hooks/board-view.ts";

const RETRY_MS = 3_000;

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

    const modeOf = (session: string): WidgetMode =>
      modes()[session] ?? watchers.get(session)?.board()?.ui.widget ?? ui().widget;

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

    const addTodo = async (session: string, response: BoardResponse) => {
      const workspace =
        response.workspaces.length === 1
          ? response.workspaces[0].workspace
          : await context.ui.dialog.select({
              title: "Add a todo to",
              options: response.workspaces.map((board) => ({ title: board.workspace, value: board.workspace })),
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

    const openBoard = async () => {
      const session = currentSession();
      if (session === undefined) return;
      let current: string | undefined;
      for (;;) {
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
        const items = new Map(boardItems(response.workspaces).map((item) => [`${item.kind}:${item.workspace}:${item.id}`, item]));
        let pending: (() => Promise<void>) | undefined;
        const later = (action: () => Promise<void>) => {
          pending = action;
          context.ui.dialog.clear();
        };
        const picked = await context.ui.dialog.select({
          title: `agent-bridge board · ${response.agent.name}`,
          placeholder: "Enter ticks a todo or answers a question",
          current,
          options: [...items].map(([key, item]) => ({
            title: item.kind === "question" ? `? ${item.label}` : `${item.done ? "☑" : "☐"} ${item.label}`,
            value: key,
            description: item.detail.replace(/\s+/g, " "),
            category: item.workspace,
          })),
          actions: [
            { bind: "ctrl+a", title: "add todo", selection: "none", onTrigger: () => later(() => addTodo(session, response)) },
            {
              bind: "ctrl+d",
              title: "drop todo",
              onTrigger: (key: string) => {
                const item = items.get(key);
                if (item?.kind === "todo") later(() => run(session, itemCommand(item, "drop")));
              },
            },
          ],
        });
        if (pending !== undefined) {
          await pending();
          continue;
        }
        const item = picked === undefined ? undefined : items.get(picked);
        if (item === undefined) return;
        current = picked;
        if (item.kind === "question") await answer(session, item);
        else await run(session, itemCommand(item, "toggle"));
      }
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
