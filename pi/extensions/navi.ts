/**
 * /navi — conversation history navigator.
 *
 * Lists user messages and assistant replies only (no tool calls, no thinking).
 * j/k or arrows move, h/l jump between user messages, "/" enters filter mode
 * (Enter keeps only the filtered history). Enter opens a fullscreen read-only
 * view of the whole conversation, centered on the selected message.
 * The session tree is never touched and streaming keeps running.
 */

import { type ExtensionAPI, getMarkdownTheme, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { Key, Markdown, matchesKey, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

interface NaviItem {
	id: string;
	role: "user" | "assistant";
	text: string;
	label?: string;
	time: string;
}

interface BranchSource {
	getBranch(): SessionEntry[];
	getLabel(id: string): string | undefined;
}

function extractText(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (Array.isArray(content)) {
		return content
			.map((part) => {
				if (part && typeof part === "object" && (part as { type?: string }).type === "text")
					return (part as { text?: string }).text ?? "";
				return "";
			})
			.filter(Boolean)
			.join("\n")
			.trim();
	}
	return "";
}

function formatTime(iso: string): string {
	const d = new Date(iso);
	return Number.isNaN(d.getTime()) ? "" : d.toTimeString().slice(0, 5);
}

function loadItems(source: BranchSource): NaviItem[] {
	const items: NaviItem[] = [];
	for (const entry of source.getBranch()) {
		if (entry.type !== "message") continue;
		const msg = entry.message as { role?: string; content?: unknown };
		if (msg.role !== "user" && msg.role !== "assistant") continue;
		const text = extractText(msg.content);
		if (!text) continue;
		items.push({
			id: entry.id,
			role: msg.role,
			text,
			label: source.getLabel(entry.id),
			time: formatTime(entry.timestamp),
		});
	}
	return items;
}

function queryTokens(query: string): string[] {
	return query.trim() ? query.trim().toLowerCase().split(/\s+/) : [];
}

function applyFilter(items: NaviItem[], tokens: string[]): NaviItem[] {
	if (tokens.length === 0) return items;
	return items.filter((item) => {
		const haystack = `${item.text}\n${item.label ?? ""}`.toLowerCase();
		return tokens.every((token) => haystack.includes(token));
	});
}

export default function navi(pi: ExtensionAPI) {
	pi.registerCommand("navi", {
		description: "Browse conversation history (user + assistant only): / filter, Enter fullscreen view, x close",
		handler: async (args, ctx) => {
			if (ctx.mode !== "tui") {
				ctx.ui.notify("/navi requires interactive mode", "warning");
				return;
			}

			const currentFile = ctx.sessionManager.getSessionFile();
			let allItems = loadItems(ctx.sessionManager);
			let filter = args.trim();
			let lastSelected: NaviItem | undefined;

			while (true) {
				// --- list mode (inline, replaces the editor) ---
				let items = applyFilter(allItems, queryTokens(filter));
				let mode: "list" | "filter" = "list";
				let filterInput = filter;
				let selected = lastSelected ? Math.max(0, items.findIndex((i) => i.id === lastSelected!.id)) : Math.max(0, items.length - 1);
				if (selected < 0) selected = 0;
				let listTop = 0;

				const selection = await ctx.ui.custom<NaviItem | "quit" | undefined>((tui, theme, _keybindings, done) => {
					let finished = false;
					const finish = (value: NaviItem | "quit" | undefined) => {
						if (!finished) {
							finished = true;
							done(value);
						}
					};
					const height = () => Math.max(6, tui.terminal.rows - 2);

					const move = (delta: number) => {
						selected = Math.max(0, Math.min(items.length - 1, selected + delta));
					};
					const moveUser = (delta: number) => {
						for (let i = selected + delta; i >= 0 && i < items.length; i += delta) {
							if (items[i]?.role === "user") {
								selected = i;
								return;
							}
						}
					};
					const keepSelectedVisible = () => {
						const visible = height() - 2;
						if (selected < listTop) listTop = selected;
						else if (selected >= listTop + visible) listTop = selected - visible + 1;
						listTop = Math.max(0, Math.min(listTop, Math.max(0, items.length - visible)));
					};

					const handleInput = (data: string) => {
						if (mode === "filter") {
							if (matchesKey(data, Key.escape)) {
								filterInput = filter;
								mode = "list";
							} else if (matchesKey(data, Key.enter)) {
								filter = filterInput.trim();
								items = applyFilter(allItems, queryTokens(filter));
								selected = Math.min(selected, Math.max(0, items.length - 1));
								mode = "list";
							} else if (matchesKey(data, Key.backspace) || data === "\x7f") {
								filterInput = filterInput.slice(0, -1);
							} else if (data.length === 1 && data >= " ") {
								filterInput += data;
							}
							return;
						}
						if (matchesKey(data, Key.escape) || data === "q" || data === "x") finish("quit");
						else if (matchesKey(data, Key.up) || data === "k") move(-1);
						else if (matchesKey(data, Key.down) || data === "j") move(1);
						else if (data === "h") moveUser(-1);
						else if (data === "l") moveUser(1);
						else if (matchesKey(data, Key.pageUp)) move(-(height() - 2));
						else if (matchesKey(data, Key.pageDown)) move(height() - 2);
						else if (matchesKey(data, Key.home)) selected = 0;
						else if (matchesKey(data, Key.end)) selected = Math.max(0, items.length - 1);
						else if (matchesKey(data, Key.enter)) {
							const item = items[selected];
							if (item) finish(item);
						}
						else if (data === "/") {
							filterInput = filter;
							mode = "filter";
						}
					};

					const render = (width: number): string[] => {
						const w = Math.max(1, width);
						const lines: string[] = [];
						if (mode === "filter") {
							lines.push(theme.fg("accent", `filter: ${filterInput}${theme.fg("dim", "█")}`));
							lines.push(theme.fg("dim", "Enter apply • Esc cancel"));
							return lines;
						}
						const filterInfo = filter ? theme.fg("warning", ` [${filter}]`) : "";
						lines.push(theme.fg("dim", `navi: ${items.length}/${allItems.length}${filterInfo}`));
						keepSelectedVisible();
						const visible = height() - 2;
						for (let i = listTop; i < Math.min(listTop + visible, items.length); i++) {
							const item = items[i];
							if (!item) continue;
							const marker = i === selected ? theme.fg("accent", "> ") : "  ";
							const role = item.role === "user" ? theme.fg("accent", "You") : theme.fg("success", "Ast");
							const preview = item.text.split("\n")[0] ?? "";
							const maxWidth = Math.max(1, w - 12);
							const truncated = visibleWidth(preview) > maxWidth ? `${preview.slice(0, Math.max(0, maxWidth - 1))}…` : preview;
							const label = item.label ? theme.fg("muted", ` #${item.label}`) : "";
							lines.push(`${marker}${role} ${theme.fg("muted", `${item.time} `)}${i === selected ? theme.fg("text", truncated) : truncated}${label}`);
						}
						if (items.length === 0) lines.push(theme.fg("muted", "  (no match)"));
						lines.push(theme.fg("dim", "k/j move • h/l user msg • / filter • Enter open • x quit"));
						return lines;
					};

					return { render, invalidate: () => tui.requestRender(), handleInput };
				});

				if (!selection || selection === "quit") break;
				lastSelected = selection;

				// --- fullscreen view (overlay covering the terminal) ---
				const viewSource: BranchSource = ctx.sessionManager;
				const viewName = ctx.sessionManager.getSessionName() ?? currentFile ?? "session";
				let viewItems = applyFilter(loadItems(viewSource), queryTokens(filter));
				let viewLines: { lines: string[]; width: number; offsets: Map<string, number> } | undefined;
				let viewTop = 0;
				let centerId: string | undefined = selection.id;

				const viewResult = await ctx.ui.custom<"back" | "quit">((tui, theme, _keybindings, done) => {
					let finished = false;
					const finish = (value: "back" | "quit") => {
						if (!finished) {
							finished = true;
							done(value);
						}
					};
					const height = () => Math.max(6, tui.terminal.rows);

					const buildLines = (width: number) => {
						const lines: string[] = [];
						const offsets = new Map<string, number>();
						for (const item of viewItems) {
							offsets.set(item.id, lines.length);
							const roleLabel = item.role === "user" ? theme.fg("accent", "You") : theme.fg("success", "Assistant");
							const meta = [item.time, item.label ? `#${item.label}` : undefined].filter(Boolean).join(" ");
							lines.push(theme.fg("dim", `${roleLabel}${meta ? theme.fg("muted", `  ${meta}`) : ""}`));
							if (item.role === "assistant") {
								lines.push(...new Markdown(item.text, 0, 0, getMarkdownTheme()).render(width));
							} else {
								for (const line of wrapTextWithAnsi(item.text, width)) lines.push(line);
							}
							lines.push("");
						}
						viewLines = { lines, width, offsets };
					};

					const handleInput = (data: string) => {
						const visible = height() - 2;
						const maxTop = () => Math.max(0, (viewLines?.lines.length ?? 1) - visible);
						const scroll = (delta: number) => {
							viewTop = Math.max(0, Math.min(maxTop(), viewTop + delta));
						};
						if (data === "x") finish("quit");
						else if (matchesKey(data, Key.escape) || data === "q") finish("back");
						else if (matchesKey(data, Key.up) || data === "k") scroll(-1);
						else if (matchesKey(data, Key.down) || data === "j") scroll(1);
						else if (data === "u") scroll(-Math.floor(visible / 2));
						else if (data === "d") scroll(Math.floor(visible / 2));
						else if (matchesKey(data, Key.pageUp) || data === "b") scroll(-visible);
						else if (matchesKey(data, Key.pageDown) || data === "f") scroll(visible);
						else if (matchesKey(data, Key.home)) viewTop = 0;
						else if (matchesKey(data, Key.end)) viewTop = maxTop();
					};

					const render = (width: number): string[] => {
						const w = Math.max(1, width);
						if (!viewLines || viewLines.width !== w) buildLines(w);
						const body = viewLines!.lines;
						const visible = height() - 2;
						if (centerId !== undefined) {
							const offset = viewLines!.offsets.get(centerId);
							if (offset !== undefined) viewTop = Math.max(0, Math.min(offset, Math.max(0, body.length - visible)));
							centerId = undefined;
						}
						viewTop = Math.max(0, Math.min(viewTop, Math.max(0, body.length - visible)));
						const lines: string[] = [];
						lines.push(theme.fg("dim", `navi: ${theme.fg("text", viewName)}${filter ? theme.fg("warning", ` [${filter}]`) : ""}`));
						for (const line of body.slice(viewTop, viewTop + visible)) lines.push(line);
						lines.push(
							theme.fg("dim", `k/j line • d/u half page • f/b page • Home/End • Esc back • x close  (${Math.min(viewTop + 1, body.length)}-${Math.min(viewTop + visible, body.length)}/${body.length})`),
						);
						while (lines.length < height()) lines.push("");
						return lines;
					};

					return { render, invalidate: () => tui.requestRender(), handleInput };
				}, {
					overlay: true,
					overlayOptions: { width: "100%", maxHeight: "100%", anchor: "top-left", margin: 0 },
				});
				if (viewResult === "quit") break;
			}
		},
	});
}
