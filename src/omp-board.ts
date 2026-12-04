import { boardItems, clean, type Board, type BoardItem } from "../claude-plugin/hooks/board-view.ts";

export interface PageTheme {
  fg(color: string, text: string): string;
  bold(text: string): string;
  inverse(text: string): string;
}

type Tone = "heading" | "body" | "muted" | "question" | "recommended" | "workspace";

interface Line {
  text: string;
  tone: Tone;
  item?: number;
}

export type BoardKey = "up" | "down" | "confirm" | "close" | "add" | "drop";

const HINTS = "↑↓ move   ⏎ tick off / answer   a add   d drop   esc close";
const CSI_ARROW = /^\x1b\[(?:1;(\d+)(?::(\d))?)?([AB])$/;
const CSI_U = /^\x1b\[(\d+)(?::\d*)*(?:;(\d+)(?::(\d))?)?u$/;
const SHIFT = 1;
const CTRL = 4;
const RELEASE = "3";

export function boardKey(data: string): BoardKey | undefined {
  if (data === "\x1bOA") return "up";
  if (data === "\x1bOB") return "down";
  const arrow = CSI_ARROW.exec(data);
  if (arrow !== null) return arrow[2] === RELEASE ? undefined : arrow[3] === "A" ? "up" : "down";
  const csi = CSI_U.exec(data);
  if (csi === null && data.length !== 1) return undefined;
  if (csi?.[3] === RELEASE) return undefined;
  const code = csi === null ? data.charCodeAt(0) : Number(csi[1]);
  const mods = csi?.[2] === undefined ? 0 : Number(csi[2]) - 1;
  if (code === 3 || (code === 99 && (mods & CTRL) !== 0)) return "close";
  if ((mods & ~SHIFT) !== 0) return undefined;
  const keys: Record<number, BoardKey> = { 27: "close", 113: "close", 13: "confirm", 10: "confirm", 32: "confirm", 107: "up", 106: "down", 97: "add", 100: "drop" };
  return keys[code];
}

function wrap(text: string, width: number, indent: string, first = indent): string[] {
  const lines: string[] = [];
  for (const paragraph of clean(text).split("\n")) {
    let line = "";
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      const prefix = lines.length === 0 ? first : indent;
      if (line !== "" && prefix.length + line.length + word.length + 1 > width) {
        lines.push(prefix + line);
        line = "";
      }
      line = line === "" ? word : `${line} ${word}`;
    }
    if (line !== "") lines.push((lines.length === 0 ? first : indent) + line);
  }
  return lines;
}

export function itemKey(item: BoardItem): string {
  return `${item.workspace}/${item.kind}/${item.id}`;
}

export function boardPage(boards: Board[], width: number): { lines: Line[]; items: BoardItem[] } {
  const items = boardItems(boards);
  const lines: Line[] = [];
  const blank = () => lines.push({ text: "", tone: "body" });
  const indexOf = (board: Board, kind: BoardItem["kind"], id: string) =>
    items.findIndex((item) => item.workspace === board.workspace && item.kind === kind && item.id === id);
  for (const board of boards) {
    if (boards.length > 1) {
      if (lines.length > 0) blank();
      lines.push({ text: clean(`⇄ ${board.workspace}   desk ${board.desk.name ?? board.desk.address}`), tone: "workspace" });
    }
    blank();
    lines.push({ text: "OVERVIEW", tone: "heading" });
    if (board.overview === null) lines.push({ text: "  The desk has not posted an overview yet.", tone: "muted" });
    else for (const text of wrap(board.overview, width, "  ")) lines.push({ text, tone: "body" });

    if (board.questions.length > 0) {
      blank();
      lines.push({ text: `QUESTIONS FOR YOU · ${board.questions.length}`, tone: "heading" });
      for (const question of board.questions) {
        const item = indexOf(board, "question", question.id);
        const body = question.trust === "untrusted" ? `(untrusted) ${question.body}` : question.body;
        wrap(body, width, "    ", "  ? ").forEach((text, i) => lines.push({ text, tone: "question", ...(i === 0 ? { item } : {}) }));
        const details = question.details;
        if (details !== null) {
          for (const text of wrap(details.context, width, "    ")) lines.push({ text, tone: "muted" });
          (details.options ?? []).forEach((option, i) => {
            for (const text of wrap(option, width, "       ", `    ${i + 1}. `)) lines.push({ text, tone: "body" });
          });
          if (details.recommendation !== undefined) {
            for (const text of wrap(`recommended: ${details.recommendation}`, width, "      ", "    → ")) lines.push({ text, tone: "recommended" });
          }
        }
        blank();
      }
      lines.pop();
    }

    if (board.statuses.length > 0) {
      blank();
      lines.push({ text: "AGENTS", tone: "heading" });
      const names = board.statuses.map((status) => clean(status.name ?? status.address));
      const column = Math.min(24, Math.max(...names.map((name) => name.length)) + 2);
      board.statuses.forEach((status, i) => {
        const text = status.trust === "untrusted" ? `(untrusted) ${status.text}` : status.text;
        for (const line of wrap(text, width, " ".repeat(column + 4), `  ● ${names[i].padEnd(column)}`)) lines.push({ text: line, tone: "body" });
      });
    }

    blank();
    lines.push({ text: `TODOS · ${board.todos.open.length} open · ${board.todos.done} done`, tone: "heading" });
    if (board.todos.open.length === 0 && board.todos.recentlyDone.length === 0) lines.push({ text: "  Nothing to do yet. Press a to add one.", tone: "muted" });
    for (const todo of [...board.todos.open, ...board.todos.recentlyDone]) {
      const item = indexOf(board, "todo", todo.id);
      wrap(todo.text, width, "    ", `  ${todo.done ? "☑" : "☐"} `).forEach((text, i) =>
        lines.push({ text, tone: todo.done ? "muted" : "body", ...(i === 0 ? { item } : {}) }),
      );
    }
  }
  return { lines, items };
}

const TONES: Record<Tone, string | undefined> = {
  heading: "accent",
  workspace: "accent",
  body: undefined,
  muted: "muted",
  question: "warning",
  recommended: "success",
};

function fitted(text: string, width: number): string {
  return text.length > width ? `${text.slice(0, Math.max(0, width - 1))}…` : text.padEnd(width);
}

export function framePage(
  page: { lines: Line[]; items: BoardItem[] },
  boards: Board[],
  selected: number,
  top: number,
  size: { width: number; height: number },
  note: string,
  theme: PageTheme,
): string[] {
  const inner = size.width - 4;
  const border = (text: string) => theme.fg("border", text);
  const titleLeft = boards.length === 1 ? ` agent-bridge board · ${boards[0].workspace} ` : " agent-bridge board ";
  const titleRight = boards.length === 1 ? ` desk ${clean(boards[0].desk.name ?? boards[0].desk.address)} ` : "";
  const fill = Math.max(0, size.width - 3 - titleLeft.length - titleRight.length - 1);
  const header = `${border("╭─")}${theme.bold(theme.fg("accent", titleLeft))}${border("─".repeat(fill))}${theme.fg("muted", titleRight)}${border("─╮")}`;
  const body = size.height - 3;
  const shown = page.lines.slice(top, top + body).map((line) => {
    const text = fitted(line.item !== undefined && line.item === selected ? `▌${line.text.slice(1)}` : line.text, inner);
    const tone = TONES[line.tone];
    const colored = line.item !== undefined && line.item === selected ? theme.inverse(text) : tone === undefined ? text : theme.fg(tone, text);
    return `${border("│")} ${line.tone === "heading" || line.tone === "workspace" ? theme.bold(colored) : colored} ${border("│")}`;
  });
  const empty = Array.from({ length: body - shown.length }, () => `${border("│")} ${" ".repeat(inner)} ${border("│")}`);
  const tone = note.startsWith("agent-bridge failed") ? "error" : "success";
  const status = `${border("│")} ${theme.fg(tone, fitted(note, inner))} ${border("│")}`;
  const scroll = page.lines.length > body ? ` ${top + 1}–${Math.min(page.lines.length, top + body)} of ${page.lines.length} ` : "";
  const hints = ` ${HINTS} `;
  const footerFill = Math.max(0, size.width - 3 - hints.length - scroll.length - 1);
  const footer = `${border("╰─")}${theme.fg("muted", hints)}${border("─".repeat(footerFill))}${theme.fg("muted", scroll)}${border("─╯")}`;
  return [header, ...shown, ...empty, status, footer];
}
