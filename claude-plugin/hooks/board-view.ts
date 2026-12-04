export const WIDGET_MODES = ["compact", "full", "off"] as const;
export type WidgetMode = (typeof WIDGET_MODES)[number];

export interface UiSettings {
  widget: WidgetMode;
  keys: { toggle: string; board: string };
}

export interface QuestionDetails {
  context: string;
  options?: string[];
  recommendation?: string;
}

export interface Todo {
  id: string;
  text: string;
  addedBy: string;
  source: "user" | null;
  done: boolean;
  doneBy: string | null;
  created: string;
}

export type Trust = "local" | "trusted" | "untrusted";

export interface Status {
  address: string;
  name?: string;
  text: string;
  updated: string;
  trust?: Trust;
}

export interface Board {
  workspace: string;
  desk: { address: string; name?: string };
  overview: string | null;
  statuses: Status[];
  questions: { id: string; author: string; body: string; details: QuestionDetails | null; created: string; trust?: Trust }[];
  decisions: { question: string; answer: string; author?: string; created: string }[];
  todos: { open: Todo[]; recentlyDone: Todo[]; done: number };
}

export interface BoardResponse {
  revision: number;
  ui: UiSettings;
  agent: { id: string; name: string; address: string };
  workspaces: Board[];
}

export interface BoardItem {
  kind: "todo" | "question";
  workspace: string;
  id: string;
  label: string;
  detail: string;
  done: boolean;
}

const COMPACT_OVERVIEW_LINES = 2;
const FULL_OVERVIEW_LINES = 6;

export function nextWidgetMode(mode: WidgetMode): WidgetMode {
  return WIDGET_MODES[(WIDGET_MODES.indexOf(mode) + 1) % WIDGET_MODES.length] ?? "compact";
}

export function widgetMode(response: BoardResponse, chosen: WidgetMode | undefined): WidgetMode {
  if (chosen !== undefined) return chosen;
  return response.workspaces.some((board) => board.desk.address === response.agent.address) ? response.ui.widget : "off";
}

const CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g;

export function clean(text: string): string {
  return text.replace(CONTROL, " ");
}

function marked(text: string, trust: Trust | undefined): string {
  return trust === "untrusted" ? `(untrusted) ${text}` : text;
}

function fit(text: string, width: number): string {
  const flat = clean(text).replace(/\s+/g, " ").trim();
  return flat.length <= width ? flat : `${flat.slice(0, Math.max(0, width - 1))}…`;
}

function wrap(text: string, width: number, limit: number): string[] {
  const lines: string[] = [];
  for (const paragraph of clean(text).split("\n")) {
    let line = "";
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      if (line !== "" && line.length + word.length + 1 > width) {
        lines.push(line);
        line = "";
      }
      line = line === "" ? word : `${line} ${word}`;
    }
    if (line !== "") lines.push(line);
  }
  return lines.length > limit ? [...lines.slice(0, limit - 1), fit(lines.slice(limit - 1).join(" "), width)] : lines;
}

function who(entry: { address: string; name?: string }): string {
  return entry.name ?? entry.address;
}

export function boardLines(boards: Board[], mode: WidgetMode, width: number): string[] {
  if (mode === "off") return [];
  const inner = Math.max(10, width - 2);
  return boards.flatMap((board) => {
    const questions = board.questions.length;
    const header = [
      `⇄ ${board.workspace}`,
      questions > 0 ? `${questions} question${questions === 1 ? "" : "s"} for you` : undefined,
      `${board.todos.open.length} todo${board.todos.open.length === 1 ? "" : "s"} open`,
      mode === "full" ? `desk ${who(board.desk)}` : undefined,
    ];
    const lines = [fit(header.filter((part) => part !== undefined).join(" · "), width)];
    const overviewLines = mode === "full" ? FULL_OVERVIEW_LINES : COMPACT_OVERVIEW_LINES;
    if (board.overview !== null) lines.push(...wrap(board.overview, inner, overviewLines).map((line) => `  ${line}`));
    if (mode === "full") {
      for (const question of board.questions) lines.push(`  ? ${fit(marked(question.body, question.trust), inner - 2)}`);
      for (const status of board.statuses) lines.push(`  ${fit(marked(`${who(status)}: ${status.text}`, status.trust), inner)}`);
    }
    return lines;
  });
}

export function boardItems(boards: Board[]): BoardItem[] {
  return boards.flatMap((board) => [
    ...board.questions.map((q) => ({
      kind: "question" as const,
      workspace: board.workspace,
      id: q.id,
      label: clean(marked(q.body, q.trust)),
      detail: clean(
        [
          q.details?.context,
          ...(q.details?.options ?? []).map((option, i) => `${i + 1}. ${option}`),
          q.details?.recommendation === undefined ? undefined : `Recommended: ${q.details.recommendation}`,
        ]
          .filter((part) => part !== undefined)
          .join("\n"),
      ),
      done: false,
    })),
    ...[...board.todos.open, ...board.todos.recentlyDone].map((todo) => ({
      kind: "todo" as const,
      workspace: board.workspace,
      id: todo.id,
      label: clean(todo.text),
      detail: todo.done ? `done by ${todo.doneBy}` : `added by ${todo.source === "user" ? "you" : todo.addedBy}`,
      done: todo.done,
    })),
  ]);
}

export function itemCommand(item: BoardItem, action: "toggle" | "drop" | "answer", text = ""): string {
  if (action === "answer") return `answer ${item.id}@${item.workspace} ${text}`;
  if (action === "drop") return `drop ${item.id} ${item.workspace}`;
  return `${item.done ? "undo" : "done"} ${item.id} ${item.workspace}`;
}
