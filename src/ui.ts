import type { ExtensionContext, MessageRenderer } from "@earendil-works/pi-coding-agent";
import type { EventDeliveryDetails } from "./event-bus.ts";

export const STATUS_KEY = "poo";
export const HINT_WIDGET_KEY = "poo-hint";
export const HINT_TEXT = "ctrl+shift+b or /bg to run in background";
const COLLAPSED_PREVIEW_LINES = 6;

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

export function updateStatusBar(ctx: ExtensionContext | undefined, counts: StatusCounts): void {
	if (!ctx?.hasUI) return;
	ctx.ui.setStatus(STATUS_KEY, formatStatusText(counts));
}

export function setForegroundHint(ctx: ExtensionContext | undefined, active: boolean, showHints: boolean): void {
	if (!ctx?.hasUI) return;
	ctx.ui.setWidget(HINT_WIDGET_KEY, active && showHints ? [HINT_TEXT] : undefined, {
		placement: "belowEditor",
	});
}

function messageContentToText(content: string | readonly { type: string; text?: string }[]): string {
	if (typeof content === "string") return content;
	const parts: string[] = [];
	for (const block of content) {
		if (block.type === "text" && typeof block.text === "string") {
			parts.push(block.text);
		}
	}
	return parts.join("\n");
}

function wrapLine(line: string, width: number): string[] {
	if (width <= 0 || line.length <= width) return [line];
	const out: string[] = [];
	for (let i = 0; i < line.length; i += width) {
		out.push(line.slice(i, i + width));
	}
	return out;
}

/** Build a compact TUI renderer for `<job>` and `<feed>` event messages. */
export function createEventMessageRenderer(): MessageRenderer<EventDeliveryDetails> {
	return (message, options, theme) => {
		const details = message.details;
		const badgeParts: string[] = [];
		if (details) {
			if (details.jobCount > 0) badgeParts.push(`${details.jobCount} ${details.jobCount === 1 ? "job" : "jobs"}`);
			if (details.feedCount > 0) badgeParts.push(`${details.feedCount} ${details.feedCount === 1 ? "feed" : "feeds"}`);
			if (details.coalesced) badgeParts.push("coalesced");
		}
		const headerText = badgeParts.length > 0 ? `[poo] ${badgeParts.join(" · ")}` : "[poo] event";
		const body = messageContentToText(message.content);
		const rawLines = body.length === 0 ? [] : body.split("\n");
		const visibleLines =
			options.expanded || rawLines.length <= COLLAPSED_PREVIEW_LINES
				? rawLines
				: [...rawLines.slice(0, COLLAPSED_PREVIEW_LINES), `… (${rawLines.length - COLLAPSED_PREVIEW_LINES} more lines)`];

		return {
			render(width: number): string[] {
				const maxW = Math.max(10, width);
				const lines = [theme.fg("accent", headerText)];
				for (const raw of visibleLines) {
					for (const wrapped of wrapLine(raw, maxW)) {
						lines.push(theme.fg("muted", wrapped));
					}
				}
				return lines;
			},
			invalidate(): void {
				// Stateless renderer.
			},
		};
	};
}
