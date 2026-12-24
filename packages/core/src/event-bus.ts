import { escapeXml, renderJobElement, truncateHeadTail, unescapeXml } from "./output.ts";
import {
	OUTPUT_MAX_BYTES,
	type DeliveryMode,
	type FeedQueueItem,
	type HeldReason,
	type JobOutcome,
	type JobQueueItem,
	type JobResultPayload,
	type OnIdleMode,
	type PooToolsConfig,
	type QueueItem,
} from "./types.ts";

export interface EventBusOptions {
	/** The persisted/delivered message type the sink sees in delivery
	 * options. Each adapter names its own (pi: "pi-poo-tools"); the neutral
	 * default exists so a bare core EventBus still renders coherently. */
	customType?: string;
}

export const DEFAULT_EVENT_CUSTOM_TYPE = "poo-tools";
export const DEFAULT_FEED_BACKLOG = 16;
export const TIMER_FEED_BACKLOG = 1;

export type EventTrigger = "job" | "feed" | "user_turn";
export type EventDeliveryMode = "steer" | "followUp" | "nextTurn";

export interface JobDisplayItem {
	kind: "job";
	seq: number;
	id: string;
	tool: string;
	outcome: JobOutcome;
	exitCode?: number | null;
	signal?: NodeJS.Signals | null;
	elapsedMs: number;
	summary?: string;
	body: string;
	logPath?: string;
	heldReason?: HeldReason;
}

export interface FeedDisplayItem {
	kind: "feed";
	seq: number;
	id: string;
	feedName: string;
	from?: string;
	body: string;
	/** Raw unescaped content extracted from `<data>...</data>` when present. */
	data?: string;
	heldReason?: HeldReason;
}

export type EventDisplayItem = JobDisplayItem | FeedDisplayItem;

export interface EventDeliveryDetails {
	items: EventDisplayItem[];
	count: number;
	jobCount: number;
	feedCount: number;
	trigger: EventTrigger;
	delivery: EventDeliveryMode;
	coalesced: boolean;
	wokeIdle: boolean;
	unattendedWakeCount: number;
	droppedCount: number;
}

export interface EventDeliveryOptions {
	customType: string;
	display: boolean;
	details: EventDeliveryDetails;
	deliverAs: EventDeliveryMode;
	triggerTurn: boolean;
}

export interface EventDeliverySink {
	isIdle(): boolean;
	isSettling?: () => boolean;
	sendMessage(content: string, options: EventDeliveryOptions): boolean | void;
}

export interface EnqueueJobOptions {
	delivery?: DeliveryMode;
	onIdle?: OnIdleMode;
	timestamp?: number;
}

export interface EnqueueFeedOptions {
	maxPending?: number;
}

export interface DrainedTurnBundle {
	content: string;
	details: EventDeliveryDetails;
}

function formatJobBody(payload: JobResultPayload): string {
	const { stdout, stderr, summary } = payload;
	if (stdout.length > 0 && stderr.length > 0) {
		const sep = stdout.endsWith("\n") ? "" : "\n";
		return `${stdout}${sep}[stderr]\n${stderr}`;
	}
	if (stderr.length > 0) {
		return `[stderr]\n${stderr}`;
	}
	if (stdout.length > 0) {
		return stdout;
	}
	return summary ?? "";
}

function formatFeedElement(item: FeedQueueItem): string {
	const trimmed = item.content.trim();
	// Pass through content already framed by agent-feeds-core renderFeedElement,
	// rejecting multiple/injected <feed> blocks so untrusted text cannot spoof tags.
	if (trimmed.startsWith("<feed ") && trimmed.endsWith("</feed>") && !trimmed.slice(6).includes("<feed ")) {
		return trimmed;
	}
	const attrs = [`name="${escapeXml(item.feedName)}"`, `id="${escapeXml(item.id)}"`];
	if (item.from !== undefined && item.from.length > 0) {
		attrs.push(`from="${escapeXml(item.from)}"`);
	}
	const body = escapeXml(item.content);
	if (body.length === 0) {
		return `<feed ${attrs.join(" ")}></feed>`;
	}
	return `<feed ${attrs.join(" ")}>\n${body}\n</feed>`;
}

/** Format a batch of queued job and feed items as XML blocks separated by blank lines. */
export function formatBatch(items: readonly QueueItem[]): string {
	return items
		.map((item) => {
			if (item.kind === "job") {
				const { payload } = item;
				return renderJobElement({
					id: payload.id,
					tool: payload.tool,
					outcome: payload.outcome,
					exitCode: payload.exitCode,
					elapsedMs: payload.elapsedMs,
					logPath: payload.logPath,
					body: formatJobBody(payload),
				});
			}
			return formatFeedElement(item);
		})
		.join("\n\n");
}

function triggerFor(items: readonly QueueItem[]): "job" | "feed" {
	return items.some((item) => item.kind === "job") ? "job" : "feed";
}

function capDisplayText(text: string): string {
	if (text.length === 0) return "";
	if (Buffer.byteLength(text, "utf8") <= OUTPUT_MAX_BYTES) return text;
	return truncateHeadTail(text, { maxBytes: OUTPUT_MAX_BYTES, maxLines: Number.MAX_SAFE_INTEGER }).text;
}

function parseXmlAttrs(rawAttrs: string): Record<string, string> {
	const attrs: Record<string, string> = {};
	const re = /([a-zA-Z_][\w-]*)="([^"]*)"/g;
	for (const match of rawAttrs.matchAll(re)) {
		const key = match[1];
		const value = match[2];
		if (key !== undefined && value !== undefined) {
			attrs[key] = unescapeXml(value);
		}
	}
	return attrs;
}

function isSingleFeedWrapper(trimmed: string): boolean {
	return trimmed.startsWith("<feed ") && trimmed.endsWith("</feed>") && !trimmed.slice(6).includes("<feed ");
}

/** Extract clean unescaped human text, metadata, and optional `<data>` payload from a feed item's content. */
export function parseFeedContent(
	rawContent: string,
	fallbackName: string,
	fallbackFrom?: string,
): { feedName: string; from?: string; body: string; data?: string; id?: string } {
	const trimmed = rawContent.trim();
	if (!isSingleFeedWrapper(trimmed)) {
		return {
			feedName: fallbackName,
			from: fallbackFrom,
			body: rawContent,
		};
	}

	const openTagEnd = trimmed.indexOf(">");
	if (openTagEnd === -1) {
		return {
			feedName: fallbackName,
			from: fallbackFrom,
			body: rawContent,
		};
	}

	const attrs = parseXmlAttrs(trimmed.slice("<feed ".length, openTagEnd));
	const feedName = attrs.name || fallbackName;
	const from = attrs.from || fallbackFrom;
	const id = attrs.id || undefined;
	const inner = trimmed.slice(openTagEnd + 1, trimmed.length - "</feed>".length);

	let data: string | undefined;
	let humanRaw = inner;
	const dataMatch = /<data>([\s\S]*?)<\/data>/.exec(inner);
	if (dataMatch && dataMatch[1] !== undefined) {
		const unescapedData = unescapeXml(dataMatch[1]).trim();
		if (unescapedData.length > 0) data = unescapedData;
		humanRaw = inner.slice(0, dataMatch.index) + inner.slice(dataMatch.index + dataMatch[0].length);
	}

	const body = unescapeXml(humanRaw).trim();
	return { feedName, from, body, data, id };
}

function parseJobOutcome(raw: string | undefined): JobOutcome {
	if (raw === "completed" || raw === "failed" || raw === "timed_out" || raw === "cancelled") {
		return raw;
	}
	return "completed";
}

function isWordCharCode(code: number): boolean {
	return (
		(code >= 48 && code <= 57) || // 0-9
		(code >= 65 && code <= 90) || // A-Z
		(code >= 97 && code <= 122) || // a-z
		code === 95 // _
	);
}

/** Parse older persisted `<job>` / `<feed>` XML message content into display items when `details.items` is absent. */
export function parseLegacyEventContent(rawContent: string): EventDisplayItem[] {
	const items: EventDisplayItem[] = [];
	const missingClose = { job: false, feed: false };
	let seq = 0;
	let pos = 0;

	let nextJobIdx = rawContent.indexOf("<job", 0);
	let nextFeedIdx = rawContent.indexOf("<feed", 0);

	while (pos < rawContent.length) {
		if (nextJobIdx !== -1 && nextJobIdx < pos) {
			nextJobIdx = rawContent.indexOf("<job", pos);
		}
		if (nextFeedIdx !== -1 && nextFeedIdx < pos) {
			nextFeedIdx = rawContent.indexOf("<feed", pos);
		}
		let tagStart: number;
		let tag: "job" | "feed";
		if (nextJobIdx === -1 && nextFeedIdx === -1) break;
		if (nextJobIdx !== -1 && (nextFeedIdx === -1 || nextJobIdx < nextFeedIdx)) {
			tagStart = nextJobIdx;
			tag = "job";
		} else {
			tagStart = nextFeedIdx;
			tag = "feed";
		}

		const nameEnd = tagStart + tag.length + 1;
		if (nameEnd < rawContent.length && isWordCharCode(rawContent.charCodeAt(nameEnd))) {
			pos = tagStart + 1;
			continue;
		}

		const openEnd = rawContent.indexOf(">", nameEnd);
		if (openEnd === -1) break;

		let rawAttrs: string;
		let rawInner: string;
		if (rawContent.charCodeAt(openEnd - 1) === 47 /* '/' */) {
			rawAttrs = rawContent.slice(nameEnd, openEnd - 1);
			rawInner = "";
			pos = openEnd + 1;
		} else if (missingClose[tag]) {
			pos = openEnd + 1;
			continue;
		} else {
			const closeTag = `</${tag}>`;
			const closeIdx = rawContent.indexOf(closeTag, openEnd + 1);
			if (closeIdx === -1) {
				missingClose[tag] = true;
				pos = openEnd + 1;
				continue;
			}
			rawAttrs = rawContent.slice(nameEnd, openEnd);
			rawInner = rawContent.slice(openEnd + 1, closeIdx);
			pos = closeIdx + closeTag.length;
		}

		const attrs = parseXmlAttrs(rawAttrs);
		seq++;

		if (tag === "job") {
			const exitRaw = attrs.exit_code;
			const exitParsed = exitRaw !== undefined && exitRaw !== "" ? Number(exitRaw) : undefined;
			const elapsedRaw = attrs.elapsed_ms;
			const elapsedParsed = elapsedRaw !== undefined && elapsedRaw !== "" ? Number(elapsedRaw) : 0;
			const item: JobDisplayItem = {
				kind: "job",
				seq,
				id: attrs.id || `j${seq}`,
				tool: attrs.tool || "bash",
				outcome: parseJobOutcome(attrs.outcome),
				elapsedMs: Number.isFinite(elapsedParsed) ? elapsedParsed : 0,
				body: unescapeXml(rawInner).replace(/^\r?\n/, "").replace(/\r?\n$/, ""),
			};
			if (exitParsed !== undefined && Number.isFinite(exitParsed)) item.exitCode = exitParsed;
			if (attrs.signal) item.signal = attrs.signal as NodeJS.Signals;
			if (attrs.log) item.logPath = attrs.log;
			items.push(item);
			continue;
		}

		let data: string | undefined;
		let humanRaw = rawInner;
		const dataStart = rawInner.indexOf("<data>");
		if (dataStart !== -1) {
			const dataEnd = rawInner.indexOf("</data>", dataStart + 6);
			if (dataEnd !== -1) {
				const unescapedData = unescapeXml(rawInner.slice(dataStart + 6, dataEnd)).trim();
				if (unescapedData.length > 0) data = unescapedData;
				humanRaw = rawInner.slice(0, dataStart) + rawInner.slice(dataEnd + 7);
			}
		}
		const item: FeedDisplayItem = {
			kind: "feed",
			seq,
			id: attrs.id || attrs.name || `f${seq}`,
			feedName: attrs.name || "feed",
			body: unescapeXml(humanRaw).trim(),
		};
		if (attrs.from) item.from = attrs.from;
		if (data !== undefined) item.data = data;
		items.push(item);
	}
	return items;
}

/** Convert a queued job or feed item into a compact, unescaped display item for TUI rendering. */
export function toDisplayItem(item: QueueItem): EventDisplayItem {
	if (item.kind === "job") {
		const { payload } = item;
		const display: JobDisplayItem = {
			kind: "job",
			seq: item.seq,
			id: payload.id,
			tool: payload.tool,
			outcome: payload.outcome,
			elapsedMs: payload.elapsedMs,
			body: capDisplayText(formatJobBody(payload)),
		};
		if (payload.exitCode !== undefined) display.exitCode = payload.exitCode;
		if (payload.signal !== undefined) display.signal = payload.signal;
		if (payload.summary !== undefined && payload.summary.length > 0) display.summary = payload.summary;
		if (payload.logPath !== undefined && payload.logPath.length > 0) display.logPath = payload.logPath;
		if (item.heldReason !== undefined) display.heldReason = item.heldReason;
		return display;
	}

	const parsed = parseFeedContent(item.content, item.feedName, item.from);
	const display: FeedDisplayItem = {
		kind: "feed",
		seq: item.seq,
		id: item.id,
		feedName: parsed.feedName,
		body: capDisplayText(parsed.body),
	};
	if (parsed.from !== undefined && parsed.from.length > 0) display.from = parsed.from;
	if (parsed.data !== undefined && parsed.data.length > 0) display.data = capDisplayText(parsed.data);
	if (item.heldReason !== undefined) display.heldReason = item.heldReason;
	return display;
}

function buildDetails(
	items: QueueItem[],
	trigger: EventTrigger,
	delivery: EventDeliveryMode,
	wokeIdle: boolean,
	unattendedWakeCount: number,
	droppedCount: number,
): EventDeliveryDetails {
	let jobCount = 0;
	let feedCount = 0;
	for (const item of items) {
		if (item.kind === "job") jobCount++;
		else feedCount++;
	}
	return {
		items: items.map(toDisplayItem),
		count: items.length,
		jobCount,
		feedCount,
		trigger,
		delivery,
		coalesced: items.length > 1,
		wokeIdle,
		unattendedWakeCount,
		droppedCount,
	};
}

/**
 * Unified ordered event queue and Pi delivery coordinator.
 *
 * Mirrors poo's deliverJobResults + handleIdleJobResults semantics:
 * - While streaming: delivers unheld items immediately (`steer` wins over `followUp`).
 * - While settling: defers until `onAgentSettled()`.
 * - While idle: wakes once if any item has `onIdle === "wake"` and wake cap allows,
 *   coalescing all queued items (including previously held `onIdle: "hold"` feeds).
 */
export class EventBus {
	private readonly config: PooToolsConfig;
	private readonly sink: EventDeliverySink;
	private readonly customType: string;
	private readonly feedCaps = new Map<string, number>();
	private queue: QueueItem[] = [];
	private nextSeq = 0;
	private unattendedWakeCount = 0;
	private droppedCount = 0;

	constructor(config: PooToolsConfig, sink: EventDeliverySink, options: EventBusOptions = {}) {
		this.config = config;
		this.sink = sink;
		this.customType = options.customType ?? DEFAULT_EVENT_CUSTOM_TYPE;
	}

	setFeedMaxPending(feedName: string, maxPending: number): void {
		const normalized = Math.max(0, Math.floor(maxPending));
		this.feedCaps.set(feedName, normalized);
	}

	getFeedMaxPending(feedName: string): number {
		const configured = this.feedCaps.get(feedName);
		if (configured !== undefined) return configured;
		return feedName === "timer" ? TIMER_FEED_BACKLOG : DEFAULT_FEED_BACKLOG;
	}

	enqueueJob(payload: JobResultPayload, opts?: EnqueueJobOptions): void {
		const item: JobQueueItem = {
			kind: "job",
			seq: ++this.nextSeq,
			id: payload.id,
			timestamp: opts?.timestamp ?? Date.now(),
			payload,
			delivery: opts?.delivery ?? "steer",
			onIdle: opts?.onIdle ?? this.config.onIdle,
		};
		this.queue.push(item);
		this.flush();
	}

	enqueueFeed(item: Omit<FeedQueueItem, "kind" | "seq">, opts?: EnqueueFeedOptions): void {
		const cap =
			opts?.maxPending !== undefined ? Math.max(0, Math.floor(opts.maxPending)) : this.getFeedMaxPending(item.feedName);
		if (cap === 0) {
			this.droppedCount++;
			return;
		}

		const queued: FeedQueueItem = {
			...item,
			kind: "feed",
			seq: ++this.nextSeq,
		};
		this.queue.push(queued);
		this.enforceFeedCap(item.feedName, cap);
		this.flush();
	}

	flush(): boolean {
		if (this.queue.length === 0) return false;
		let settling = false;
		try {
			settling = Boolean(this.sink.isSettling?.());
		} catch {
			return false;
		}
		if (settling) return false;

		let idle: boolean;
		try {
			idle = this.sink.isIdle();
		} catch {
			return false;
		}

		if (!idle) {
			return this.flushStreaming();
		}
		return this.flushIdle();
	}

	drainHeldForUserTurn(): DrainedTurnBundle | null {
		this.unattendedWakeCount = 0;
		if (this.queue.length === 0) return null;

		const batch = this.queue.sort((a, b) => a.seq - b.seq);
		this.queue = [];
		const dropped = this.droppedCount;
		this.droppedCount = 0;
		return {
			content: formatBatch(batch),
			details: buildDetails(batch, "user_turn", "nextTurn", false, 0, dropped),
		};
	}

	onUserTurnStart(): void {
		this.unattendedWakeCount = 0;
	}

	onAgentSettled(): boolean {
		return this.flush();
	}

	pendingCount(): number {
		return this.queue.length;
	}

	heldCount(): number {
		let count = 0;
		for (const item of this.queue) {
			if (item.heldReason !== undefined) count++;
		}
		return count;
	}

	getUnattendedWakeCount(): number {
		return this.unattendedWakeCount;
	}

	clear(): void {
		this.queue = [];
		this.droppedCount = 0;
	}

	private enforceFeedCap(feedName: string, cap: number): void {
		let feedCount = 0;
		for (const item of this.queue) {
			if (item.kind === "feed" && item.feedName === feedName) feedCount++;
		}
		while (feedCount > cap) {
			// Drop the oldest item for this feed by acceptance seq, not array position.
			let oldestIndex = -1;
			let oldestSeq = Number.POSITIVE_INFINITY;
			for (let i = 0; i < this.queue.length; i++) {
				const entry = this.queue[i];
				if (entry !== undefined && entry.kind === "feed" && entry.feedName === feedName && entry.seq < oldestSeq) {
					oldestSeq = entry.seq;
					oldestIndex = i;
				}
			}
			if (oldestIndex === -1) break;
			this.queue.splice(oldestIndex, 1);
			feedCount--;
			this.droppedCount++;
		}
	}

	private flushStreaming(): boolean {
		const deliverable: QueueItem[] = [];
		const remaining: QueueItem[] = [];
		for (const item of this.queue) {
			if (item.heldReason === undefined) deliverable.push(item);
			else remaining.push(item);
		}
		if (deliverable.length === 0) return false;

		deliverable.sort((a, b) => a.seq - b.seq);
		const delivery: DeliveryMode = deliverable.some((item) => item.delivery === "steer") ? "steer" : "followUp";
		const dropped = this.droppedCount;
		this.droppedCount = 0;
		this.queue = remaining;

		const details = buildDetails(
			deliverable,
			triggerFor(deliverable),
			delivery,
			false,
			this.unattendedWakeCount,
			dropped,
		);
		const delivered = this.safeSend(formatBatch(deliverable), {
			customType: this.customType,
			display: true,
			details,
			deliverAs: delivery,
			triggerTurn: true,
		});
		if (!delivered) {
			this.restore(deliverable, dropped);
			return false;
		}
		return true;
	}

	private flushIdle(): boolean {
		const hasWakingItem = this.queue.some((item) => item.onIdle === "wake");
		if (!hasWakingItem) {
			for (const item of this.queue) {
				if (item.heldReason === undefined) item.heldReason = "on_idle";
			}
			return false;
		}

		const cap = this.config.maxUnattendedWakes;
		if (cap > 0 && this.unattendedWakeCount >= cap) {
			for (const item of this.queue) {
				if (item.onIdle === "wake") {
					item.heldReason = "wake_limit";
				} else if (item.heldReason === undefined) {
					item.heldReason = "on_idle";
				}
			}
			return false;
		}

		// Sweep every queued item (including previously held on_idle feeds) into one wake.
		const batch = this.queue.sort((a, b) => a.seq - b.seq);
		this.queue = [];
		const dropped = this.droppedCount;
		this.droppedCount = 0;
		const nextWakeCount = this.unattendedWakeCount + 1;

		const details = buildDetails(batch, triggerFor(batch), "steer", true, nextWakeCount, dropped);
		const delivered = this.safeSend(formatBatch(batch), {
			customType: this.customType,
			display: true,
			details,
			deliverAs: "steer",
			triggerTurn: true,
		});
		if (!delivered) {
			this.restore(batch, dropped);
			return false;
		}
		this.unattendedWakeCount = nextWakeCount;
		return true;
	}

	private safeSend(content: string, options: EventDeliveryOptions): boolean {
		try {
			return this.sink.sendMessage(content, options) !== false;
		} catch {
			return false;
		}
	}

	private restore(items: QueueItem[], dropped: number): void {
		this.queue = [...items, ...this.queue].sort((a, b) => a.seq - b.seq);
		this.droppedCount += dropped;
	}
}
