import { boardItems, clean, type Board, type BoardItem } from "../claude-plugin/hooks/board-view.ts";

export interface PageTheme {
  fg(color: string, text: string): string;
  bold(text: string): string;
}

interface Line {
  text: string;
  color?: string;
  bold?: boolean;
  item?: number;
}

export const PAGE_HINT = "↑↓ move · enter tick off or answer · d drop · a add a todo · esc close";

function wrap(text: string, width: number, indent: string): string[] {
  const lines: string[] = [];
  for (const paragraph of clean(text).split("\n")) {
    let line = "";
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      if (line !== "" && indent.length + line.length + word.length + 1 > width) {
        lines.push(indent + line);
        line = "";
      }
      line = line === "" ? word : `${line} ${word}`;
    }
    if (line !== "") lines.push(indent + line);
  }
  return lines;
}

export function itemKey(item: BoardItem): string {
  return `${item.workspace}/${item.kind}/${item.id}`;
}

export function boardPage(boards: Board[], width: number): { lines: Line[]; items: BoardItem[] } {
  const items = boardItems(boards);
  const lines: Line[] = [];
  const indexOf = (board: Board, kind: BoardItem["kind"], id: string) =>
    items.findIndex((item) => item.workspace === board.workspace && item.kind === kind && item.id === id);
  const heading = (text: string) => lines.push({ text: ` ${text}`, color: "accent", bold: true });
  for (const board of boards) {
    if (lines.length > 0) lines.push({ text: "" });
    lines.push({ text: clean(` ⇄ ${board.workspace} · desk ${board.desk.name ?? board.desk.address}`), bold: true });
    if (board.overview !== null) {
      heading("Overview");
      for (const text of wrap(board.overview, width, "   ")) lines.push({ text });
    }
    if (board.questions.length > 0) {
      heading("Questions for you");
      for (const question of board.questions) {
        const item = indexOf(board, "question", question.id);
        const marked = question.trust === "untrusted" ? `(untrusted) ${question.body}` : question.body;
        wrap(`? ${marked}`, width, "   ").forEach((text, i) => lines.push({ text, ...(i === 0 ? { item } : {}) }));
        const detail = items[item]?.detail ?? "";
        for (const text of wrap(detail, width, "     ")) lines.push({ text, color: "muted" });
      }
    }
    if (board.statuses.length > 0) {
      heading("Agents");
      for (const status of board.statuses) {
        const marked = status.trust === "untrusted" ? `(untrusted) ${status.text}` : status.text;
        for (const text of wrap(`${status.name ?? status.address}: ${marked}`, width, "   ")) lines.push({ text });
      }
    }
    heading(`Todos (${board.todos.open.length} open, ${board.todos.done} done)`);
    if (board.todos.open.length === 0 && board.todos.recentlyDone.length === 0) lines.push({ text: "   nothing yet", color: "muted" });
    for (const todo of [...board.todos.open, ...board.todos.recentlyDone]) {
      const item = indexOf(board, "todo", todo.id);
      wrap(`${todo.done ? "☑" : "☐"} ${todo.text}`, width, "   ").forEach((text, i) =>
        lines.push({ text, ...(todo.done ? { color: "muted" } : {}), ...(i === 0 ? { item } : {}) }),
      );
    }
  }
  return { lines, items };
}

export function paint(lines: Line[], selected: number, theme: PageTheme): string[] {
  return lines.map((line) => {
    const text = line.item !== undefined && line.item === selected ? `❯${line.text.slice(1)}` : line.text;
    const colored = line.item === selected ? theme.fg("accent", text) : line.color === undefined ? text : theme.fg(line.color, text);
    return line.bold === true ? theme.bold(colored) : colored;
  });
}
