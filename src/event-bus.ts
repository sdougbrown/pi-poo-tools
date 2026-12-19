import { escapeXml, renderJobElement } from "./output.ts";
import type {
	DeliveryMode,
	FeedQueueItem,
	JobQueueItem,
	JobResultPayload,
	OnIdleMode,
	PooToolsConfig,
	QueueItem,
} from "./types.ts";

export const EVENT_CUSTOM_TYPE = "pi-poo-tools";
export const DEFAULT_FEED_BACKLOG = 16;
export const TIMER_FEED_BACKLOG = 1;

export type EventTrigger = "job" | "feed" | "user_turn";
export type EventDeliveryMode = "steer" | "followUp" | "nextTurn";

export interface EventDeliveryDetails {
	items: QueueItem[];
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
		items,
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
	private readonly feedCaps = new Map<string, number>();
	private queue: QueueItem[] = [];
	private nextSeq = 0;
	private unattendedWakeCount = 0;
	private droppedCount = 0;

	constructor(config: PooToolsConfig, sink: EventDeliverySink) {
		this.config = config;
		this.sink = sink;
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
		if (this.sink.isSettling?.()) return false;

		if (!this.sink.isIdle()) {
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
			customType: EVENT_CUSTOM_TYPE,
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
			customType: EVENT_CUSTOM_TYPE,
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
