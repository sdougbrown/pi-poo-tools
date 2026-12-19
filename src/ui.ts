import type { ExtensionContext, MessageRenderer, Theme } from "@earendil-works/pi-coding-agent";
import { Box, Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
	parseFeedContent,
	parseLegacyEventContent,
	type EventDeliveryDetails,
	type EventDisplayItem,
	type FeedDisplayItem,
	type JobDisplayItem,
} from "./event-bus.ts";
import { formatDuration } from "./feeds-bridge.ts";
import type { JobOutcome } from "./types.ts";

export const STATUS_KEY = "poo";
export const HINT_WIDGET_KEY = "poo-hint";
export const HINT_TEXT = "ctrl+shift+b or /bg to run in background";
const COLLAPSED_SINGLE_LINES = 6;
const COLLAPSED_MULTI_LINES = 4;
const EXPANDED_DATA_MAX_LINES = 80;

export interface StatusCounts {
	bounded: number;
	service: number;
	feeds: number;
}

/** Format active counts for the Pi footer status bar, or `undefined` to clear it. */
export function formatStatusText(counts: StatusCounts): string | undefined {
	const parts: string[] = [];
	if (counts.bounded > 0) parts.push(`${counts.bounded} ${counts.bounded === 1 ? "job" : "jobs"}`);
	if (counts.service > 0) parts.push(`${counts.service} svc`);
	if (counts.feeds > 0) parts.push(`${counts.feeds} ${counts.feeds === 1 ? "feed" : "feeds"}`);
	if (parts.length === 0) return undefined;
	return `poo: ${parts.join(" · ")}`;
}

export function isStaleContextError(err: unknown): boolean {
	return err instanceof Error && /stale after session replacement or reload/i.test(err.message);
}

export function updateStatusBar(ctx: ExtensionContext | undefined, counts: StatusCounts): boolean {
	if (!ctx) return true;
	try {
		if (!ctx.hasUI) return true;
		ctx.ui.setStatus(STATUS_KEY, formatStatusText(counts));
		return true;
	} catch (err) {
		if (isStaleContextError(err)) return false;
		throw err;
	}
}

export function setForegroundHint(ctx: ExtensionContext | undefined, active: boolean, showHints: boolean): boolean {
	if (!ctx) return true;
	try {
		if (!ctx.hasUI) return true;
		ctx.ui.setWidget(HINT_WIDGET_KEY, active && showHints ? [HINT_TEXT] : undefined, {
			placement: "belowEditor",
		});
		return true;
	} catch (err) {
		if (isStaleContextError(err)) return false;
		throw err;
	}
}

function messageContentToText(content: string | readonly { type: string; text?: string }[]): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (block && typeof block === "object" && block.type === "text" && typeof block.text === "string") {
			parts.push(block.text);
		}
	}
	return parts.join("\n");
}

function splitBodyLines(body: string): string[] {
	if (body.length === 0) return [];
	const lines = body.split(/\r?\n/);
	while (lines.length > 0 && lines[lines.length - 1] === "") {
		lines.pop();
	}
	return lines;
}

function selectTailPreview(lines: string[], maxLines: number): { visible: string[]; earlierCount: number } {
	const nonEmptyIndices: number[] = [];
	for (let i = 0; i < lines.length; i++) {
		if ((lines[i] ?? "").trim().length > 0) nonEmptyIndices.push(i);
	}
	if (nonEmptyIndices.length === 0) return { visible: [], earlierCount: 0 };
	if (nonEmptyIndices.length <= maxLines) {
		const firstIdx = nonEmptyIndices[0]!;
		const lastIdx = nonEmptyIndices[nonEmptyIndices.length - 1]!;
		return { visible: lines.slice(firstIdx, lastIdx + 1), earlierCount: 0 };
	}
	const startIdx = nonEmptyIndices[nonEmptyIndices.length - maxLines]!;
	const visible = nonEmptyIndices.slice(-maxLines).map((idx) => lines[idx] ?? "");
	const hasEarlierContent = lines.slice(0, startIdx).some((line) => line.trim().length > 0);
	return { visible, earlierCount: hasEarlierContent ? startIdx : 0 };
}

function formatExpandedData(rawData: string): string[] {
	let formatted = rawData;
	try {
		formatted = JSON.stringify(JSON.parse(rawData), null, 2);
	} catch {
		// Non-JSON or byte-capped truncated JSON: render raw unescaped text.
	}
	const lines = formatted.split(/\r?\n/);
	if (lines.length <= EXPANDED_DATA_MAX_LINES) return lines;
	const hidden = lines.length - EXPANDED_DATA_MAX_LINES;
	return [...lines.slice(0, EXPANDED_DATA_MAX_LINES), `… ${hidden} more data ${hidden === 1 ? "line" : "lines"}`];
}

function isJobOutcome(value: unknown): value is JobOutcome {
	return value === "completed" || value === "failed" || value === "timed_out" || value === "cancelled";
}

function normalizeDisplayItem(raw: unknown, fallbackSeq: number): EventDisplayItem | undefined {
	if (typeof raw !== "object" || raw === null) return undefined;
	const record = raw as Record<string, unknown>;
	const seq = typeof record.seq === "number" ? record.seq : fallbackSeq;

	if (record.kind === "job") {
		if (typeof record.body === "string" && typeof record.tool === "string") {
			const item: JobDisplayItem = {
				kind: "job",
				seq,
				id: typeof record.id === "string" ? record.id : `j${seq}`,
				tool: record.tool,
				outcome: isJobOutcome(record.outcome) ? record.outcome : "completed",
				elapsedMs: typeof record.elapsedMs === "number" && Number.isFinite(record.elapsedMs) ? record.elapsedMs : 0,
				body: record.body,
			};
			if ((typeof record.exitCode === "number" && Number.isFinite(record.exitCode)) || record.exitCode === null) {
				item.exitCode = record.exitCode;
			}
			if (typeof record.signal === "string") item.signal = record.signal as NodeJS.Signals;
			if (typeof record.summary === "string" && record.summary.length > 0) item.summary = record.summary;
			if (typeof record.logPath === "string" && record.logPath.length > 0) item.logPath = record.logPath;
			if (record.heldReason === "on_idle" || record.heldReason === "wake_limit") item.heldReason = record.heldReason;
			return item;
		}
		// Legacy persisted QueueItem shape (`payload` instead of flat display fields).
		const payload = record.payload as Record<string, unknown> | undefined;
		if (payload && typeof payload === "object") {
			const stdout = typeof payload.stdout === "string" ? payload.stdout : "";
			const stderr = typeof payload.stderr === "string" ? payload.stderr : "";
			const summary = typeof payload.summary === "string" && payload.summary.length > 0 ? payload.summary : undefined;
			let body: string;
			if (stdout.length > 0 && stderr.length > 0) {
				body = `${stdout}${stdout.endsWith("\n") ? "" : "\n"}[stderr]\n${stderr}`;
			} else if (stderr.length > 0) {
				body = `[stderr]\n${stderr}`;
			} else if (stdout.length > 0) {
				body = stdout;
			} else {
				body = summary ?? "";
			}
			const item: JobDisplayItem = {
				kind: "job",
				seq,
				id: typeof payload.id === "string" ? payload.id : typeof record.id === "string" ? record.id : `j${seq}`,
				tool: typeof payload.tool === "string" ? payload.tool : "bash",
				outcome: isJobOutcome(payload.outcome) ? payload.outcome : "completed",
				elapsedMs: typeof payload.elapsedMs === "number" && Number.isFinite(payload.elapsedMs) ? payload.elapsedMs : 0,
				body,
			};
			if ((typeof payload.exitCode === "number" && Number.isFinite(payload.exitCode)) || payload.exitCode === null) {
				item.exitCode = payload.exitCode;
			}
			if (typeof payload.signal === "string") item.signal = payload.signal as NodeJS.Signals;
			if (summary !== undefined) item.summary = summary;
			if (typeof payload.logPath === "string" && payload.logPath.length > 0) item.logPath = payload.logPath;
			return item;
		}
	}

	if (record.kind === "feed") {
		if (typeof record.body === "string" && typeof record.feedName === "string") {
			const item: FeedDisplayItem = {
				kind: "feed",
				seq,
				id: typeof record.id === "string" ? record.id : record.feedName || `f${seq}`,
				feedName: record.feedName,
				body: record.body,
			};
			if (typeof record.from === "string" && record.from.length > 0) item.from = record.from;
			if (typeof record.data === "string" && record.data.length > 0) item.data = record.data;
			if (record.heldReason === "on_idle" || record.heldReason === "wake_limit") item.heldReason = record.heldReason;
			return item;
		}
		// Legacy persisted QueueItem shape (`content` instead of parsed `body`/`data`).
		if (typeof record.content === "string") {
			const fallbackName = typeof record.feedName === "string" ? record.feedName : "feed";
			const fallbackFrom = typeof record.from === "string" ? record.from : undefined;
			const parsed = parseFeedContent(record.content, fallbackName, fallbackFrom);
			const item: FeedDisplayItem = {
				kind: "feed",
				seq,
				id: typeof record.id === "string" ? record.id : parsed.id ?? parsed.feedName,
				feedName: parsed.feedName,
				body: parsed.body,
			};
			if (parsed.from !== undefined && parsed.from.length > 0) item.from = parsed.from;
			if (parsed.data !== undefined && parsed.data.length > 0) item.data = parsed.data;
			return item;
		}
	}

	return undefined;
}

function resolveDisplayItems(
	details: EventDeliveryDetails | undefined,
	content: string | readonly { type: string; text?: string }[],
): EventDisplayItem[] {
	if (details && Array.isArray(details.items) && details.items.length > 0) {
		const normalized: EventDisplayItem[] = [];
		for (let i = 0; i < details.items.length; i++) {
			const item = normalizeDisplayItem(details.items[i], i + 1);
			if (item) normalized.push(item);
		}
		if (normalized.length > 0) return normalized;
	}
	return parseLegacyEventContent(messageContentToText(content));
}

function jobOutcomeMeta(outcome: JobOutcome): { icon: string; color: "success" | "error" | "warning"; label?: string } {
	switch (outcome) {
		case "completed":
			return { icon: "✓", color: "success" };
		case "failed":
			return { icon: "✗", color: "error", label: "failed" };
		case "timed_out":
			return { icon: "✗", color: "error", label: "timed out" };
		case "cancelled":
			return { icon: "⊘", color: "warning", label: "cancelled" };
		default:
			return { icon: "✓", color: "success" };
	}
}

function styleBodyLine(line: string, theme: Theme): string {
	if (line === "[stderr]") return theme.fg("warning", line);
	return theme.fg("muted", line);
}

function renderJobItem(item: JobDisplayItem, expanded: boolean, maxBodyLines: number, theme: Theme): string[] {
	const meta = jobOutcomeMeta(item.outcome);
	const sep = theme.fg("dim", " · ");
	const parts = [
		theme.fg(meta.color, theme.bold(`${meta.icon} ${item.id}`)),
		theme.fg("muted", item.tool),
		theme.fg("muted", formatDuration(item.elapsedMs)),
	];
	if (meta.label) {
		parts.push(theme.fg(meta.color, meta.label));
	}
	if (item.exitCode !== undefined && item.exitCode !== null && item.exitCode !== 0) {
		parts.push(theme.fg("error", `exit ${item.exitCode}`));
	} else if (item.signal) {
		parts.push(theme.fg("warning", item.signal));
	}
	if (item.summary && item.summary.trim().length > 0) {
		parts.push(theme.fg("dim", item.summary.trim()));
	}

	const out: string[] = [parts.join(sep)];
	const bodyLines = splitBodyLines(item.body);

	if (expanded) {
		for (const line of bodyLines) {
			out.push(styleBodyLine(line, theme));
		}
		if (item.logPath && item.logPath.length > 0) {
			out.push(theme.fg("dim", `log: ${item.logPath}`));
		}
		return out;
	}

	const { visible, earlierCount } = selectTailPreview(bodyLines, maxBodyLines);
	if (earlierCount > 0) {
		out.push(theme.fg("dim", `… ${earlierCount} earlier ${earlierCount === 1 ? "line" : "lines"} (ctrl+o to expand)`));
	}
	for (const line of visible) {
		out.push(styleBodyLine(line, theme));
	}
	return out;
}

function renderFeedItem(item: FeedDisplayItem, expanded: boolean, maxBodyLines: number, theme: Theme): string[] {
	const headerParts = [theme.fg("accent", theme.bold(` ${item.feedName}`))];
	if (item.from) {
		headerParts.push(theme.fg("muted", `· ${item.from}`));
	}
	const out: string[] = [headerParts.join(" ")];
	const bodyLines = splitBodyLines(item.body);
	const hasData = item.data !== undefined && item.data.length > 0;

	if (expanded) {
		for (const line of bodyLines) {
			out.push(theme.fg("muted", line));
		}
		if (hasData) {
			if (bodyLines.length > 0) out.push("");
			out.push(theme.fg("dim", "── data ──"));
			for (const line of formatExpandedData(item.data!)) {
				out.push(theme.fg("dim", line));
			}
		}
		return out;
	}

	const truncated = bodyLines.length > maxBodyLines;
	const visible = truncated ? bodyLines.slice(0, maxBodyLines) : bodyLines;
	for (const line of visible) {
		out.push(theme.fg("muted", line));
	}
	if (truncated && hasData) {
		const more = bodyLines.length - visible.length;
		out.push(theme.fg("dim", `… ${more} more ${more === 1 ? "line" : "lines"} · +data (ctrl+o to expand)`));
	} else if (truncated) {
		const more = bodyLines.length - visible.length;
		out.push(theme.fg("dim", `… ${more} more ${more === 1 ? "line" : "lines"} (ctrl+o to expand)`));
	} else if (hasData) {
		out.push(theme.fg("dim", "(+data · ctrl+o to expand)"));
	}
	return out;
}

function renderBatchHeader(items: readonly EventDisplayItem[], theme: Theme): string {
	let jobCount = 0;
	let feedCount = 0;
	for (const item of items) {
		if (item.kind === "job") jobCount++;
		else feedCount++;
	}
	const parts: string[] = [];
	if (jobCount > 0) parts.push(`${jobCount} ${jobCount === 1 ? "job" : "jobs"}`);
	if (feedCount > 0) parts.push(`${feedCount} ${feedCount === 1 ? "feed" : "feeds"}`);
	return theme.fg("accent", theme.bold(parts.join(" · ")));
}

function renderPlainFallback(text: string, expanded: boolean, theme: Theme): string[] {
	const rawLines = splitBodyLines(text);
	if (rawLines.length === 0) return [theme.fg("muted", "(empty event)")];
	const visible = expanded || rawLines.length <= COLLAPSED_SINGLE_LINES ? rawLines : rawLines.slice(0, COLLAPSED_SINGLE_LINES);
	const out = visible.map((line) => theme.fg("muted", line));
	if (!expanded && rawLines.length > visible.length) {
		const more = rawLines.length - visible.length;
		out.push(theme.fg("dim", `… ${more} more ${more === 1 ? "line" : "lines"} (ctrl+o to expand)`));
	}
	return out;
}

/** Build a padded, theme-styled TUI card renderer for `<job>` and `<feed>` event messages. */
export function createEventMessageRenderer(): MessageRenderer<EventDeliveryDetails> {
	return (message, options, theme) => {
		const expanded = Boolean(options.expanded);
		const rawPad = options.outputPad ?? 1;
		const padX = Number.isFinite(rawPad) ? Math.max(0, Math.floor(rawPad)) : 1;
		const items = resolveDisplayItems(message.details, message.content);

		let lines: string[];
		if (items.length === 0) {
			lines = renderPlainFallback(messageContentToText(message.content), expanded, theme);
		} else if (items.length === 1) {
			const item = items[0]!;
			lines =
				item.kind === "job"
					? renderJobItem(item, expanded, COLLAPSED_SINGLE_LINES, theme)
					: renderFeedItem(item, expanded, COLLAPSED_SINGLE_LINES, theme);
		} else {
			lines = [renderBatchHeader(items, theme), ""];
			for (let i = 0; i < items.length; i++) {
				const item = items[i]!;
				const itemLines =
					item.kind === "job"
						? renderJobItem(item, expanded, COLLAPSED_MULTI_LINES, theme)
						: renderFeedItem(item, expanded, COLLAPSED_MULTI_LINES, theme);
				lines.push(...itemLines);
				if (i < items.length - 1) lines.push("");
			}
		}

		const box = new Box(padX, 1, (text) => theme.bg("customMessageBg", text));
		box.addChild(new Text(lines.join("\n"), 0, 0));
		return {
			render(width: number): string[] {
				if (!Number.isFinite(width) || width <= 0) return [];
				return box.render(width).map((line) => (visibleWidth(line) > width ? truncateToWidth(line, width) : line));
			},
			invalidate(): void {
				box.invalidate();
			},
		};
	};
}
