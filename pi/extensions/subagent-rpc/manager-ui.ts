/**
 * TUI for subagents, styled after navi.ts: a flat inline list (it replaces the
 * editor) plus a fullscreen overlay view for reading one record.
 *
 * List mode shows every subagent as one line and resolves with the id to open;
 * detail mode is the fullscreen read-only screen. Its activity page renders
 * the whole transcript the way navi renders a conversation: a meta line per
 * item (kind label + elapsed time), then the item in full — assistant text as
 * Markdown, everything else wrapped — with the instruction opening the
 * transcript. `i` adds an overview of the record, `p`/`o` re-read the
 * instruction and the reply on their own.
 *
 * Both views refresh on a 1s tick so streaming children stay live.
 */

import { getMarkdownTheme, type Theme, type ThemeColor } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	type Focusable,
	Input,
	Key,
	Markdown,
	matchesKey,
	type TUI,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { canResume, type ActivityItem, type Subagent } from "./registry.ts";
import {
	formatDuration,
	formatTime,
	formatTokens,
	formatUsage,
	isFinished,
	oneLine,
	shortenPath,
	statusMeta,
	type StatusTone,
} from "./utils.ts";

export interface ManagerTheme {
	fg: Theme["fg"];
}

export interface SubagentActions {
	getAgents: () => Subagent[];
	send: (id: string, text: string) => Promise<string>;
	resume: (id: string, text?: string) => Promise<string>;
	interrupt: (id: string) => Promise<string>;
	remove: (id: string) => void;
	showPaths: (subagent: Subagent) => void;
}

export const REFRESH_INTERVAL_MS = 1_000;
/** Lines of stderr shown before the tail is cut with a pointer to the transcript. */
const STDERR_PREVIEW_LINES = 12;
/** Width of the label column on the overview page. */
const INFO_LABEL_WIDTH = 10;

const VIEW_LABEL: Record<DetailView, string> = {
	tail: "activity",
	info: "overview",
	task: "instruction",
	reply: "reply",
};
/** What the detail body shows. */
type DetailView = "tail" | "info" | "task" | "reply";

/** Color token a detail line may use (theme tokens cover the status tones). */
type EntryTone = ThemeColor;

/** One logical entry of the overview page: a colored prefix plus content that wraps under it. */
interface Entry {
	/** Already colored; its visible width is the hanging indent. */
	prefix: string;
	tone: EntryTone;
	content: string;
}

/** Human label for an activity kind, next to its marker on the transcript meta line. */
const ITEM_LABEL: Record<ActivityItem["kind"], string> = {
	system: "system",
	turn: "turn",
	text: "assistant",
	thinking: "thinking",
	tool: "tool call",
	result: "tool result",
	queue: "queued",
	ui: "dialog",
	input: "you",
	error: "error",
};

/** Marker and color for one activity item, shared with the tool-result renderer. */
export function itemPrefix(kind: ActivityItem["kind"]): { marker: string; tone: StatusTone } {
	switch (kind) {
		case "system":
			return { marker: "·", tone: "muted" };
		case "turn":
			return { marker: "—", tone: "muted" };
		case "text":
			return { marker: "▎", tone: "accent" };
		case "thinking":
			return { marker: "◌", tone: "muted" };
		case "tool":
			return { marker: "❯", tone: "accent" };
		case "result":
			return { marker: "↳", tone: "muted" };
		case "queue":
			return { marker: "⇄", tone: "muted" };
		case "ui":
			return { marker: "⚑", tone: "warning" };
		case "input":
			return { marker: "→", tone: "success" };
		case "error":
			return { marker: "✗", tone: "error" };
	}
}

/** `$1.23 96kctx 7t`: the part of the usage worth a list row's columns. */
function compactUsage(agent: Subagent): string {
	const bits: string[] = [];
	if (agent.turnCount > 0) bits.push(`${agent.turnCount}t`);
	if (agent.usage.cost > 0) bits.push(`$${agent.usage.cost < 1 ? agent.usage.cost.toFixed(3) : agent.usage.cost.toFixed(2)}`);
	if (agent.usage.contextTokens > 0) bits.push(`ctx:${formatTokens(agent.usage.contextTokens)}`);
	return bits.join(" ");
}

/** Short name for what the child is doing right now. */
function activityLabel(agent: Subagent): string {
	if (agent.pendingDialogs > 0) return `⚑${agent.pendingDialogs}`;
	if (agent.retrying) return "retrying";
	if (agent.streaming && agent.typing) return "typing";
	if (agent.streaming) return "working";
	return "";
}

/** Would `oneLine(text, max)` actually cut something? */
function wasTruncated(text: string, max: number): boolean {
	return text.replace(/\s+/g, " ").trim().length > max;
}

/**
 * Collapse to one line and cut to a *visible* width, because CJK and emoji take
 * two columns and `oneLine` counts characters.
 */
function fitOneLine(text: string, width: number): string {
	return truncateToWidth(oneLine(text, 4_000), Math.max(4, width), "…");
}

/** Shared plumbing: refresh tick, busy guard for actions, action message line. */
abstract class SubagentView implements Component, Focusable {
	/** Set by the TUI; forwarded to the embedded `Input` for IME cursor support. */
	focused = false;
	protected actionMessage: string | undefined;
	protected busy = false;
	private timer: NodeJS.Timeout;

	constructor(
		protected readonly tui: TUI,
		protected readonly theme: ManagerTheme,
		protected readonly actions: SubagentActions,
	) {
		this.timer = setInterval(() => this.tui.requestRender(), REFRESH_INTERVAL_MS);
		this.timer.unref?.();
	}

	dispose(): void {
		clearInterval(this.timer);
	}

	invalidate(): void {
		this.tui.requestRender();
	}

	abstract render(width: number): string[];
	abstract handleInput(data: string): void;

	protected agent(id: string): Subagent | undefined {
		return this.actions.getAgents().find((agent) => agent.id === id);
	}

	protected async run(action: () => Promise<string>): Promise<void> {
		if (this.busy) return;
		this.busy = true;
		this.actionMessage = "…";
		this.tui.requestRender();
		try {
			this.actionMessage = await action();
		} catch (error) {
			this.actionMessage = error instanceof Error ? error.message : String(error);
		} finally {
			this.busy = false;
			this.tui.requestRender();
		}
	}
}

// ------------------------------------------------------------------------ list

export type SubagentListResult = string | "quit";

export class SubagentListView extends SubagentView {
	private showHistory: boolean;
	private selectedIndex = 0;

	constructor(
		tui: TUI,
		theme: ManagerTheme,
		private readonly done: (result: SubagentListResult) => void,
		actions: SubagentActions,
	) {
		super(tui, theme, actions);
		const agents = actions.getAgents();
		this.showHistory = !agents.some((agent) => !isFinished(agent.status)) && agents.length > 0;
	}

	handleInput(data: string): void {
		const agents = this.visibleAgents();
		this.actionMessage = undefined;

		if (matchesKey(data, Key.escape) || data === "q" || data === "x") {
			this.done("quit");
			return;
		}
		if (matchesKey(data, Key.up) || data === "k") this.move(-1);
		else if (matchesKey(data, Key.down) || data === "j") this.move(1);
		else if (data === "h") {
			this.showHistory = !this.showHistory;
			this.selectedIndex = 0;
		} else if (matchesKey(data, Key.enter) || matchesKey(data, Key.right)) {
			const agent = agents[this.selectedIndex];
			if (agent) this.done(agent.id);
			return;
		} else if (data === "s") {
			const agent = agents[this.selectedIndex];
			if (agent) void this.run(async () => (await this.actions.interrupt(agent.id)) + ` · ${agent.id}`);
		} else if (data === "R") {
			const agent = agents[this.selectedIndex];
			if (agent) void this.run(async () => (await this.actions.resume(agent.id)) + ` · ${agent.id}`);
		} else if (data === "d" || data === "D") {
			const agent = agents[this.selectedIndex];
			if (agent) {
				this.actions.remove(agent.id);
				this.selectedIndex = Math.max(0, Math.min(this.selectedIndex, this.visibleAgents().length - 1));
				this.actionMessage = `removed ${agent.id} from the list`;
			}
		} else if (data === "c" || data === "C") {
			const agent = agents[this.selectedIndex];
			if (agent) {
				this.actions.showPaths(agent);
				this.actionMessage = `transcript path shown for ${agent.id}`;
			}
		} else {
			this.tui.requestRender();
			return;
		}

		this.tui.requestRender();
	}

	private move(delta: number): void {
		const agents = this.visibleAgents();
		this.selectedIndex = Math.max(0, Math.min(agents.length - 1, this.selectedIndex + delta));
	}

	render(width: number): string[] {
		const agents = this.visibleAgents();
		if (this.selectedIndex >= agents.length) this.selectedIndex = Math.max(0, agents.length - 1);

		const all = this.actions.getAgents();
		const running = all.filter((agent) => !isFinished(agent.status)).length;
		const body: string[] = [];

		if (agents.length === 0) {
			body.push(
				this.theme.fg(
					"muted",
					all.length === 0
						? "no subagents yet - ask the model to call the subagent tool"
						: this.showHistory
							? "no subagents in this view"
							: "no running subagents - h shows finished ones",
			),
			);
		} else {
			for (let index = 0; index < agents.length; index++) {
				body.push(this.renderRow(agents[index]!, index === this.selectedIndex, width - 4));
			}
		}

		if (this.actionMessage) body.push(this.theme.fg("dim", this.actionMessage));
		body.push(this.theme.fg("dim", "k/j move · Enter open · s stop · R resume · d drop · c path · x close"));
		return this.frame(
			body,
			width,
			`subagent · ${running} running · ${all.length - running} history${this.showHistory ? "" : " · h all"}`,
		);
	}

	/** Thin frame around the list, so the picker reads as one panel. */
	private frame(body: string[], width: number, title: string): string[] {
		const inner = Math.max(1, width - 4); // the borders plus one space of padding on each side
		const edge = (text: string) => this.theme.fg("border", text);
		const head = `─ ${title} `;
		const lines = [edge(`╭${head}${"─".repeat(Math.max(0, width - 2 - visibleWidth(head)))}╮`)];
		const row = (content: string) => {
			const line = truncateToWidth(content, inner, "…", true);
			return edge("│ ") + line + " ".repeat(Math.max(0, inner - visibleWidth(line))) + " " + edge(" │");
		};
		for (const line of body) lines.push(row(line));
		lines.push(edge(`╰${"─".repeat(Math.max(1, width - 2))}╯`));
		return lines;
	}

	/** One row: status, name, id, elapsed, what it is doing, cost. */
	private renderRow(agent: Subagent, selected: boolean, width: number): string {
		const meta = statusMeta(agent.status);
		const elapsed = formatDuration((agent.endedAt ?? Date.now()) - agent.startedAt);
		const activity = activityLabel(agent);
		const marker = selected ? this.theme.fg("accent", "> ") : "  ";
		const status = this.theme.fg(meta.tone, `${meta.icon} ${meta.label}`);
		const name = this.theme.fg(selected ? "accent" : "text", agent.name);
		const tail = [
			agent.readOnly ? this.theme.fg("muted", "ro") : "",
			this.theme.fg("dim", elapsed.padStart(6)),
			activity ? this.theme.fg(agent.pendingDialogs > 0 ? "warning" : "accent", activity) : "",
			canResume(agent) ? this.theme.fg("warning", "↻") : "",
			this.theme.fg("dim", compactUsage(agent)),
		]
			.filter(Boolean)
			.join(" ");
		const line = `${marker}${status} ${name} ${this.theme.fg("dim", agent.id)} ${tail}`;
		return truncateToWidth(line, width, "…", true);
	}

	private visibleAgents(): Subagent[] {
		const all = this.actions.getAgents();
		if (this.showHistory) return all;
		const running = all.filter((agent) => !isFinished(agent.status));
		return running.length > 0 ? running : all;
	}
}

// ---------------------------------------------------------------------- detail

export type SubagentDetailResult = "back" | "closed";

export class SubagentDetailView extends SubagentView {
	private view: DetailView = "tail";
	private follow = true;
	private scrollTop = 0;
	private outputRows = 12;
	private lastWidth = 80;
	private composing = false;
	private input: Input | undefined;
	private bodyCache: { key: string; lines: string[] } | undefined;

	constructor(
		tui: TUI,
		theme: ManagerTheme,
		private readonly done: (result: SubagentDetailResult) => void,
		actions: SubagentActions,
		private readonly id: string,
	) {
		super(tui, theme, actions);
	}

	private height(): number {
		return Math.max(6, this.tui.terminal.rows);
	}

	handleInput(data: string): void {
		if (this.composing) {
			try {
				this.input?.handleInput(data);
			} finally {
				// Repaint on every keystroke: the composer line is rendered from here.
				this.tui.requestRender();
			}
			return;
		}

		const agent = this.agent(this.id);
		this.actionMessage = undefined;

		if (data === "x" || data === "X") {
			this.done("closed");
			return;
		}
		if (matchesKey(data, Key.escape) || data === "q" || matchesKey(data, Key.left)) {
			this.done("back");
			return;
		}
		if (!agent) {
			this.tui.requestRender();
			return;
		}

		if (matchesKey(data, Key.up) || data === "k") return this.scroll(-1);
		if (matchesKey(data, Key.down) || data === "j") return this.scroll(1);
		if (data === "u") return this.scroll(-Math.floor(this.outputRows / 2));
		if (data === "d") return this.scroll(Math.floor(this.outputRows / 2));
		if (matchesKey(data, Key.pageUp) || data === "b") return this.scroll(-this.outputRows);
		if (matchesKey(data, Key.pageDown) || data === "f") return this.scroll(this.outputRows);
		if (matchesKey(data, Key.home)) return this.setTop(0);
		if (matchesKey(data, Key.end)) return this.setTop(Number.MAX_SAFE_INTEGER);
		if (data === "t" || data === "T") return this.setView("tail");
		if (data === "i" || data === "I") return this.setView("info");
		if (data === "p" || data === "P") return this.setView("task");
		if (data === "o" || data === "O") return this.setView("reply");
		if (data === "Tab" || data === "\t") return this.cycleView();

		if (data === "r") {
			this.follow = true;
			this.scrollTop = 0;
			this.tui.requestRender();
			return;
		}
		if (data === "m" || data === "M") {
			this.startComposing();
			return;
		}
		if (data === "R") {
			void this.run(async () => (await this.actions.resume(agent.id)) + ` · ${agent.id}`);
			return;
		}
		if (data === "s") {
			void this.run(async () => (await this.actions.interrupt(agent.id)) + ` · ${agent.id}`);
			return;
		}
		if (data === "D") {
			this.actions.remove(agent.id);
			this.actionMessage = `removed ${agent.id} from the list`;
			this.done("back");
			return;
		}
		if (data === "c" || data === "C") {
			this.actions.showPaths(agent);
			this.actionMessage = "transcript path shown";
		}
		this.tui.requestRender();
	}

	render(width: number): string[] {
		this.lastWidth = Math.max(1, width);
		const lines: string[] = [];
		const agent = this.agent(this.id);
		lines.push(this.theme.fg("dim", agent ? `subagent: ${oneLine(agent.name, 40)} · ${VIEW_LABEL[this.view]}` : "subagent: gone"));

		if (!agent) {
			lines.push(this.theme.fg("muted", "  this subagent is no longer registered"));
			lines.push(this.theme.fg("dim", this.help()));
			return this.pad(lines);
		}

		lines.push(...this.header(agent, width));
		lines.push("");

		const body = this.bodyLines(agent, width);
		const pausedHint = this.view === "tail" && !this.follow;
		const reserved =
			2 +
			wrapTextWithAnsi(this.theme.fg("dim", this.help()), width).length +
			(pausedHint ? 1 : 0) +
			(this.actionMessage ? 1 : 0) +
			(this.composing ? 1 : 0);
		const visible = Math.max(1, this.height() - reserved);
		this.outputRows = visible;

		const maxTop = Math.max(0, body.length - visible);
		if (this.follow) this.scrollTop = maxTop;
		else this.scrollTop = Math.min(this.scrollTop, maxTop);
		for (let index = 0; index < visible; index++) {
			const line = body[this.scrollTop + index];
			if (line !== undefined) lines.push(line);
		}
		if (body.length === 0) lines.push(this.theme.fg("muted", "  (no output yet)"));

		if (pausedHint) {
			lines.push(this.theme.fg("dim", `  ⏸ paused at line ${Math.min(this.scrollTop + 1, body.length)}/${body.length} · r follows`));
		}
		if (this.composing && this.input) {
			// Keep the embedded Input's cursor marker in sync (CJK IME needs the real cursor).
			this.input.focused = this.focused;
			lines.push(this.input.render(width)[0] ?? "");
		}
		if (this.actionMessage) lines.push(this.theme.fg("dim", `  ${this.actionMessage}`));

		const help = this.help();
		const position = body.length > 0 ? `  (${Math.min(this.scrollTop + 1, body.length)}-${Math.min(this.scrollTop + visible, body.length)}/${body.length})` : "";
		lines.push(this.theme.fg("dim", help + position));
		return this.pad(lines);
	}

	private pad(lines: string[]): string[] {
		while (lines.length < this.height()) lines.push("");
		return lines;
	}

	/**
	 * State that must be visible in every view; the rest of the record lives on
	 * the overview page.
	 */
	private header(agent: Subagent, width: number): string[] {
		const meta = statusMeta(agent.status);

		const state: string[] = [this.theme.fg(meta.tone, `${meta.icon} ${meta.label}`)];
		if (!isFinished(agent.status)) {
			state.push(this.theme.fg("accent", agent.typing ? "▌ typing" : agent.streaming ? "▌ working" : "idle"));
			if (agent.retrying) state.push(this.theme.fg("warning", "↻ retrying"));
			if (agent.pendingDialogs > 0) state.push(this.theme.fg("warning", `⚑ ${agent.pendingDialogs} dialog`));
			const queued = agent.queuedSteering + agent.queuedFollowUp;
			if (queued > 0) state.push(this.theme.fg("warning", `⇄ ${queued} queued`));
			const silent = Date.now() - agent.lastActivityAt;
			if (silent > 45_000) state.push(this.theme.fg("warning", `silent ${formatDuration(silent)}`));
		}
		if (canResume(agent)) state.push(this.theme.fg("warning", "↻ resumable (R)"));
		const identity = [agent.id, agent.pid ? `pid ${agent.pid}` : "", agent.proc && !agent.proc.alive ? "child gone" : ""].filter(Boolean).join(" ");
		state.push(this.theme.fg("dim", identity));
		state.push(this.theme.fg("dim", formatDuration((agent.endedAt ?? Date.now()) - agent.startedAt)));
		const lines = [` ${this.joinFits(state, width - 1)}`];

		if (this.view !== "task") {
			const room = Math.max(8, width - 17);
			lines.push(` task ${this.theme.fg("muted", fitOneLine(agent.task, room))}${wasTruncated(agent.task, room) ? this.theme.fg("dim", " (p)") : ""}`);
		}

		const facts = [
			this.theme.fg("dim", formatUsage(agent.usage)),
			agent.model ? this.theme.fg("accent", `${agent.model}${agent.thinkingLevel ? ` (${agent.thinkingLevel})` : ""}`) : "",
			agent.outputChars > 0 ? this.theme.fg("dim", `${formatTokens(agent.outputChars)} out`) : "",
			agent.readOnly ? this.theme.fg("warning", `read-only ${agent.sandbox ?? "bwrap"}`) : "",
		].filter(Boolean);
		lines.push(` ${this.joinFits(facts, width - 1)}`);

		// An error is worth a line whenever there is one, not only once it is fatal.
		if (agent.lastError) {
			const tone: StatusTone = isFinished(agent.status) ? "error" : "warning";
			lines.push(` ${this.theme.fg(tone, `${agent.retrying ? "↻ retrying:" : "✗"} ${fitOneLine(agent.lastError, width - 12)}`)}`);
		} else if (agent.note && isFinished(agent.status)) {
			lines.push(` ${this.theme.fg(meta.tone, `note ${fitOneLine(agent.note, width - 12)}`)}`);
		}
		return lines.map((line) => truncateToWidth(line, width, "…", true));
	}

	/** Join colored parts with a separator, dropping the ones that no longer fit. */
	private joinFits(parts: string[], width: number): string {
		const separator = this.theme.fg("muted", " · ");
		const gap = visibleWidth(separator);
		let out = "";
		let used = 0;
		for (const part of parts) {
			const size = visibleWidth(part) + (out.length > 0 ? gap : 0);
			if (used + size > width) continue;
			out += (out.length > 0 ? separator : "") + part;
			used += size;
		}
		return out;
	}

	private help(): string {
		if (this.composing) return "Enter send · Esc cancel · C-u clear";
		const agent = this.agent(this.id);
		const parts = ["k/j line", "d/u half", "b/f page", "t log", "i overview", "p task", "o reply"];
		if (agent && canResume(agent)) parts.push("R resume");
		parts.push("m send", "s stop", "D drop", "c path", "Esc back", "x close");
		return parts.join(" · ");
	}

	// Rendering.

	private bodyLines(agent: Subagent, width: number): string[] {
		const key = this.signature(agent) + `:${width}`;
		if (this.bodyCache?.key === key) return this.bodyCache.lines;
		const lines =
			this.view === "info"
				? this.infoLines(agent, width)
				: this.view === "task"
					? this.taskLines(agent, width)
					: this.view === "reply"
						? this.replyLines(agent, width)
						: this.tailLines(agent, width);
		this.bodyCache = { key, lines };
		return lines;
	}

	/** Cheap change detector for the rendered detail body. */
	private signature(agent: Subagent): string {
		const last = agent.items[agent.items.length - 1];
		return [
			this.view,
			agent.items.length,
			last?.id ?? 0,
			last?.text.length ?? 0,
			agent.task.length,
			agent.lastAssistantText.length,
			agent.stderr.length,
			agent.status,
			agent.lastError ?? "",
			agent.note ?? "",
			agent.turnCount,
			agent.streaming ? 1 : 0,
			agent.pendingDialogs,
			agent.queuedSteering,
			agent.queuedFollowUp,
		].join(":");
	}

	private markdownLines(text: string, width: number): string[] {
		return [...new Markdown(text || "(empty)", 0, 0, getMarkdownTheme()).render(width)];
	}

	/**
	 * The whole transcript, the way navi renders a conversation: the instruction
	 * first, then every recorded item as a meta line (kind label + elapsed) and
	 * the item in full — assistant text as Markdown, everything else wrapped.
	 */
	private tailLines(agent: Subagent, width: number): string[] {
		const lines: string[] = [
			`${this.theme.fg("accent", "task")}${this.theme.fg("muted", `  +0s · ${agent.task.length} chars as sent`)}`,
			...this.markdownLines(agent.task, width),
			"",
		];
		for (const item of agent.items) {
			const { marker, tone } = itemPrefix(item.kind);
			const elapsed = `+${formatDuration(Math.max(0, item.time - agent.startedAt))}`;
			const live = item.live ? " ▌" : "";
			lines.push(`${this.theme.fg(tone, `${marker} ${ITEM_LABEL[item.kind]}${live}`)}${this.theme.fg("muted", `  ${elapsed}`)}`);
			const content = item.text.trim();
			if (content) {
				if (item.kind === "text") {
					lines.push(...this.markdownLines(content, width));
				} else {
					// Thinking is raw reasoning, not authored text: dim, never Markdown.
					const bodyTone = item.kind === "thinking" ? "dim" : tone;
					for (const line of wrapTextWithAnsi(this.theme.fg(bodyTone, content), Math.max(1, width - 1))) {
						lines.push(` ${line}`);
					}
				}
			}
			lines.push("");
		}
		if (!isFinished(agent.status) && (agent.streaming || agent.typing)) {
			lines.push(this.theme.fg("dim", "(streaming - r follows the newest line)"));
			lines.push("");
		}
		return lines;
	}

	/** Overview entries become lines with a hanging indent under the label column. */
	private renderEntries(entries: Entry[], inner: number): string[] {
		const out: string[] = [];
		for (const entry of entries) {
			const indent = Math.max(1, Math.round(visibleWidth(entry.prefix)));
			const contentWidth = Math.max(8, inner - indent);
			for (const raw of entry.content.split("\n")) {
				if (raw.length === 0) {
					out.push(entry.prefix);
					continue;
				}
				const wrapped = wrapTextWithAnsi(this.theme.fg(entry.tone, raw), contentWidth);
				if (wrapped.length === 0) {
					out.push(entry.prefix);
					continue;
				}
				wrapped.forEach((part, index) => out.push((index === 0 ? entry.prefix : " ".repeat(indent)) + part));
			}
		}
		return out;
	}

	/** Everything recorded about this subagent. */
	private infoLines(agent: Subagent, inner: number): string[] {
		const entries: Entry[] = [];
		const meta = statusMeta(agent.status);
		const finished = isFinished(agent.status);
		const row = (name: string, value: string, tone: EntryTone = "muted") => {
			entries.push({ prefix: " " + this.theme.fg("dim", `${name.padEnd(INFO_LABEL_WIDTH)} `), tone, content: value });
		};
		const heading = (title: string) => {
			if (entries.length > 0) entries.push({ prefix: "", tone: "dim", content: "" });
			const rule = `── ${title} `;
			// The prefix costs a column, so the rule has to stop one short of the width.
			entries.push({ prefix: " ", tone: "muted", content: rule + "─".repeat(Math.max(0, inner - 1 - visibleWidth(rule))) });
		};

		heading("record");
		row(
			"status",
			[
				`${meta.icon} ${meta.label}`,
				`turn ${agent.turnCount}`,
				finished ? "" : agent.typing ? "▌ typing" : agent.streaming ? "▌ working" : "idle",
				agent.retrying ? "↻ retrying" : "",
				agent.pendingDialogs > 0 ? `⚑ ${agent.pendingDialogs} dialog unanswered` : "",
				agent.queuedSteering + agent.queuedFollowUp > 0
					? `⇄ ${agent.queuedSteering} steering, ${agent.queuedFollowUp} follow-up queued`
					: "",
				canResume(agent) ? "↻ resumable (R resumes it in place)" : "",
			]
				.filter(Boolean)
				.join(" · "),
			meta.tone,
		);
		row(
			"child",
			[
				agent.pid ? `pid ${agent.pid}` : "no pid",
				agent.pid ? (agent.proc && !agent.proc.alive ? "exited" : "alive") : "",
				`started ${formatTime(agent.startedAt)}`,
				finished && agent.endedAt ? `ended ${formatTime(agent.endedAt)}` : "",
				`ran ${formatDuration((agent.endedAt ?? Date.now()) - agent.startedAt)}`,
				finished ? "" : `active ${formatTime(agent.lastActivityAt)}`,
			]
				.filter(Boolean)
				.join(" · "),
		);
		row(
			"model",
			[agent.model ?? "child default", agent.thinkingLevel ? `thinking ${agent.thinkingLevel}` : ""].filter(Boolean).join(" · ") ||
				"not reported yet",
		);
		row("cwd", shortenPath(agent.cwd));
		row("transcript", shortenPath(agent.transcriptPath));
		if (agent.tools) row("tools", agent.tools);
		if (agent.readOnly) {
			row(
				"sandbox",
				`${agent.sandbox ?? "bwrap"}: workspace and config read-only, only the transcript writable, network on, no host devices`,
				"warning",
			);
		}

		heading("usage");
		row("tokens", formatUsage(agent.usage) || "nothing spent yet");
		row(
			"output",
			[
				`${formatTokens(agent.outputChars)} streamed`,
				`${agent.items.length} activity items logged`,
				agent.lastAssistantText ? `${agent.lastAssistantText.length} chars of reply (o)` : "no reply yet",
			].join(" · "),
		);

		heading("problems");
		if (agent.lastError) row("error", fitOneLine(agent.lastError, inner - INFO_LABEL_WIDTH - 4), isFinished(agent.status) ? "error" : "warning");
		if (agent.note) row("note", fitOneLine(agent.note, inner - INFO_LABEL_WIDTH - 4), meta.tone);
		const stderr = agent.stderr.trim();
		if (stderr) {
			const lines = stderr.split("\n");
			const kept = lines.slice(0, STDERR_PREVIEW_LINES);
			row("stderr", kept.join("\n" + " ".repeat(INFO_LABEL_WIDTH + 1)), "error");
			if (lines.length > kept.length) {
				row("", `… ${lines.length - kept.length} more lines - the transcript has everything`, "dim");
			}
		}
		if (!agent.lastError && !agent.note && !stderr) row("", "nothing recorded", "dim");

		heading("content");
		const valueWidth = Math.max(20, inner - INFO_LABEL_WIDTH - 4);
		row("task", `${agent.task.length} chars - p reads it all`);
		row("", fitOneLine(agent.task, valueWidth));
		const reply = agent.lastAssistantText.trim();
		row(
			"reply",
			reply
				? `${reply.length} chars - o reads it all`
				: finished
					? "none recorded"
					: "still streaming (t follows the log)",
		);
		if (reply) row("", fitOneLine(reply, valueWidth), "toolOutput");
		const lastTool = [...agent.items].reverse().find((item) => item.kind === "tool");
		if (lastTool) {
			row("last tool", `${fitOneLine(lastTool.text, valueWidth - 12)} · +${formatDuration(lastTool.time - agent.startedAt)}`);
		}
		return this.renderEntries(entries, inner);
	}

	/** The whole instruction as Markdown; the header keeps the one-line summary. */
	private taskLines(agent: Subagent, width: number): string[] {
		const meta = [
			`cwd ${shortenPath(agent.cwd)}`,
			agent.model ? `model ${agent.model}${agent.thinkingLevel ? ` thinking=${agent.thinkingLevel}` : ""}` : "",
			agent.readOnly
				? `read-only child: ${agent.sandbox ?? "bwrap"} sandbox - workspace and config read-only, only the transcript is writable, network on, no host devices; tools ${agent.tools ?? "read, grep, find, ls, bash"}`
				: "",
			`transcript ${shortenPath(agent.transcriptPath)}`,
		]
			.filter(Boolean)
			.map((text) => this.theme.fg("dim", text));
		const lines = [...meta, ""];
		lines.push(...this.markdownLines(agent.task, width));
		if (agent.lastAssistantText.trim()) {
			lines.push("", this.theme.fg("dim", "the reply lives on key o"));
		}
		return lines;
	}

	/** The whole reply as Markdown, plus whatever the child wrote to stderr. */
	private replyLines(agent: Subagent, width: number): string[] {
		const dim = (text: string): string => this.theme.fg("dim", text);
		const lines = [""];
		const note = agent.status === "settled" ? undefined : agent.note;
		// The header already carries `lastError`; only a note adds something here.
		if (note && note !== agent.lastError) lines.push(this.theme.fg("error", note));

		const reply = agent.lastAssistantText.trim();
		if (reply) {
			lines.push(dim(`${reply.length} chars of reply`));
			lines.push(...this.markdownLines(reply, width));
		} else {
			lines.push(dim(agent.streaming ? "(reply still streaming - t shows the live log)" : "(no assistant reply recorded)"));
		}

		const stderr = agent.stderr.trim();
		if (stderr) {
			lines.push("", this.theme.fg("error", "stderr"));
			const stderrLines = stderr.split("\n");
			for (const line of stderrLines.slice(0, STDERR_PREVIEW_LINES)) {
				lines.push(this.theme.fg("error", truncateToWidth(line, width, "…", true)));
			}
			if (stderrLines.length > STDERR_PREVIEW_LINES) {
				lines.push(dim(`… ${stderrLines.length - STDERR_PREVIEW_LINES} more lines`));
			}
		}
		if (canResume(agent)) {
			lines.push("", this.theme.fg("warning", "↻ R resumes this task in place (m sends it an instruction too)"));
		}
		lines.push("", dim(`full child output: ${shortenPath(agent.transcriptPath)}`));
		return lines;
	}

	private scroll(delta: number): void {
		const agent = this.agent(this.id);
		if (!agent) return;
		const total = this.bodyLines(agent, this.lastWidth).length;
		const maxTop = Math.max(0, total - this.outputRows);
		if (maxTop === 0) return;
		if (this.follow) {
			this.follow = false;
			this.scrollTop = maxTop;
		}
		this.setTop(this.scrollTop + delta);
	}

	private setTop(top: number): void {
		const agent = this.agent(this.id);
		const total = agent ? this.bodyLines(agent, this.lastWidth).length : 0;
		const maxTop = Math.max(0, total - this.outputRows);
		this.scrollTop = Math.max(0, Math.min(maxTop, top));
		if (this.scrollTop >= maxTop) this.follow = true;
		this.tui.requestRender();
	}

	private setView(next: DetailView): void {
		if (this.view === next) return;
		this.view = next;
		// Only the activity tail follows the child; everything else starts at the
		// top so nothing above the fold gets lost.
		this.follow = next === "tail";
		this.scrollTop = 0;
		this.bodyCache = undefined;
		this.tui.requestRender();
	}

	private cycleView(): void {
		const order: DetailView[] = ["tail", "info", "task", "reply"];
		const next = order[(order.indexOf(this.view) + 1) % order.length]!;
		this.setView(next);
	}

	// ------------------------------------------------------------------ compose

	private startComposing(): void {
		this.composing = true;
		const target = this.agent(this.id);
		const resumable = target ? canResume(target) : false;
		this.input = new Input({
			prompt: resumable ? "↻ " : "↳ ",
			placeholder: resumable
				? "resume this task in place (Enter continues it, empty Enter just says \"continue\")"
				: "message this subagent (Enter sends as steer/prompt)",
		});
		this.input.focused = this.focused;
		this.input.onSubmit = (value) => {
			const text = value.trim();
			this.stopComposing();
			const agent = this.agent(this.id);
			// An empty message only makes sense as "continue": a running task needs real input.
			if (!agent || (text.length === 0 && !canResume(agent))) {
				this.tui.requestRender();
				return;
			}
			void this.run(async () => this.actions.send(agent.id, text));
		};
		this.input.onEscape = () => {
			this.stopComposing();
			this.tui.requestRender();
		};
		this.tui.requestRender();
	}

	private stopComposing(): void {
		this.composing = false;
		this.input = undefined;
	}
}