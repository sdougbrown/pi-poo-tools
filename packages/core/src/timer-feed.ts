import { renderFeedElement } from "@dougbots/agent-feeds-core";
import { MAX_TIMEOUT_MS, type DeliveryMode, type FeedInspectInfo, type FeedQueueItem, type FeedSummary } from "./types.ts";

const MIN_DURATION_MS = 1_000;
const MAX_DATE_MS = 8.64e15; // ECMAScript Date max representable timestamp.
const CRON_MAX_YEARS = 5;

const DURATION_TOKEN_RE = /([0-9]+(?:\.[0-9]+)?|\.[0-9]+)(ns|us|µs|μs|ms|s|m|h)/y;
const DURATION_UNITS_MS: Readonly<Record<string, number>> = {
	ns: 1e-6,
	us: 1e-3,
	µs: 1e-3,
	μs: 1e-3,
	ms: 1,
	s: 1_000,
	m: 60_000,
	h: 3_600_000,
};

/**
 * Parse a Go-style compound duration (e.g. "500ms", "30s", "5m", "1h30m", "2m30s")
 * into milliseconds. Returns `null` if the string is not a valid non-negative duration.
 *
 * Callers enforcing timer schedule limits should additionally check `ms >= 1000`.
 */
export function parseDurationMs(expr: string): number | null {
	const trimmed = expr.trim();
	if (trimmed === "") return null;
	if (trimmed === "0") return 0;

	let index = 0;
	let totalMs = 0;
	while (index < trimmed.length) {
		DURATION_TOKEN_RE.lastIndex = index;
		const match = DURATION_TOKEN_RE.exec(trimmed);
		if (!match) return null;
		const value = Number(match[1]);
		const unit = match[2];
		if (!Number.isFinite(value) || unit === undefined) return null;
		const factor = DURATION_UNITS_MS[unit];
		if (factor === undefined) return null;
		totalMs += value * factor;
		index = DURATION_TOKEN_RE.lastIndex;
	}
	if (!Number.isFinite(totalMs) || totalMs < 0) return null;
	return Math.round(totalMs);
}

export interface ParsedCron {
	expr: string;
	minute: ReadonlySet<number>;
	hour: ReadonlySet<number>;
	dom: ReadonlySet<number>;
	month: ReadonlySet<number>;
	dow: ReadonlySet<number>;
	domStar: boolean;
	dowStar: boolean;
}

function parseCronField(
	text: string,
	min: number,
	max: number,
	sundaySeven: boolean,
): { values: Set<number>; isStar: boolean } {
	const values = new Set<number>();
	const normalize = (value: number): number => (sundaySeven && value === 7 ? 0 : value);

	if (text === "*") {
		for (let value = min; value <= max; value++) values.add(normalize(value));
		return { values, isStar: true };
	}

	for (const item of text.split(",")) {
		if (item === "") throw new Error(`list "${text}" has an empty item`);
		const slashIdx = item.indexOf("/");
		let base = item;
		let step = 1;
		let hasStep = false;
		if (slashIdx >= 0) {
			if (item.indexOf("/", slashIdx + 1) >= 0) {
				throw new Error(`invalid step expression "${item}"`);
			}
			base = item.slice(0, slashIdx);
			const rawStep = item.slice(slashIdx + 1);
			if (!/^[0-9]+$/.test(rawStep)) {
				throw new Error(`step in "${item}" is not a positive integer`);
			}
			step = Number(rawStep);
			if (step <= 0) {
				throw new Error(`step in "${item}" is not a positive integer`);
			}
			hasStep = true;
		}

		let start: number;
		let end: number;
		if (base === "*") {
			start = min;
			end = max;
		} else if (base.includes("-")) {
			const parts = base.split("-");
			if (parts.length !== 2 || !/^[0-9]+$/.test(parts[0] ?? "") || !/^[0-9]+$/.test(parts[1] ?? "")) {
				throw new Error(`invalid range "${base}"`);
			}
			start = Number(parts[0]);
			end = Number(parts[1]);
		} else {
			if (!/^[0-9]+$/.test(base)) {
				throw new Error(`"${base}" is not a number`);
			}
			start = Number(base);
			end = hasStep ? max : start;
		}

		if (start < min || start > max || end < min || end > max || start > end) {
			throw new Error(`"${item}" is outside ${min}-${max}`);
		}
		for (let value = start; value <= end; value += step) {
			values.add(normalize(value));
		}
	}

	return { values, isStar: false };
}

/**
 * Parse a standard 5-field cron expression (`minute hour day-of-month month day-of-week`).
 * Supports wildcard, step (e.g. step-2), single values, ranges, range steps, comma lists, and both 0 and 7 for Sunday.
 */
export function parseCron(expr: string): ParsedCron {
	const trimmed = expr.trim();
	const fields = trimmed.split(/\s+/);
	if (trimmed === "" || fields.length !== 5) {
		throw new Error(`cron schedule "${trimmed}" must have exactly 5 fields`);
	}
	const minute = parseCronField(fields[0]!, 0, 59, false);
	const hour = parseCronField(fields[1]!, 0, 23, false);
	const dom = parseCronField(fields[2]!, 1, 31, false);
	const month = parseCronField(fields[3]!, 1, 12, false);
	const dow = parseCronField(fields[4]!, 0, 7, true);
	return {
		expr: trimmed,
		minute: minute.values,
		hour: hour.values,
		dom: dom.values,
		month: month.values,
		dow: dow.values,
		domStar: dom.isStar,
		dowStar: dow.isStar,
	};
}

function cronDayMatches(parsed: ParsedCron, date: Date): boolean {
	const domMatch = parsed.dom.has(date.getDate());
	const dowMatch = parsed.dow.has(date.getDay());
	if (parsed.domStar && parsed.dowStar) return true;
	if (parsed.domStar) return dowMatch;
	if (parsed.dowStar) return domMatch;
	return domMatch || dowMatch;
}

/** Compute the first local-time timestamp (ms) strictly after `afterMs` matching `parsed`. */
export function nextCronTime(parsed: ParsedCron, afterMs: number): number {
	const d = new Date(afterMs);
	d.setSeconds(0, 0);
	d.setMinutes(d.getMinutes() + 1);

	const limitMs = afterMs + CRON_MAX_YEARS * 366 * 24 * 60 * 60 * 1_000;
	while (d.getTime() < limitMs) {
		if (!parsed.month.has(d.getMonth() + 1)) {
			d.setMonth(d.getMonth() + 1, 1);
			d.setHours(0, 0, 0, 0);
			continue;
		}
		if (!cronDayMatches(parsed, d)) {
			d.setDate(d.getDate() + 1);
			d.setHours(0, 0, 0, 0);
			continue;
		}
		if (!parsed.hour.has(d.getHours())) {
			d.setHours(d.getHours() + 1, 0, 0, 0);
			continue;
		}
		if (!parsed.minute.has(d.getMinutes())) {
			d.setMinutes(d.getMinutes() + 1, 0, 0);
			continue;
		}
		return d.getTime();
	}
	throw new Error(`cron schedule "${parsed.expr}" does not fire within ${CRON_MAX_YEARS} years`);
}

export type TimerSchedule =
	| { kind: "interval"; expr: string; everyMs: number }
	| { kind: "cron"; expr: string; cron: ParsedCron };

/** Parse a timer schedule: either a Go duration (`>= 1s`) or a 5-field cron expression. */
export function parseTimerSchedule(expr: string, nowMs = Date.now()): TimerSchedule {
	const schedule = expr.trim();
	if (schedule === "") {
		throw new Error("timer schedule is required");
	}
	const durationMs = parseDurationMs(schedule);
	if (durationMs !== null) {
		if (durationMs < MIN_DURATION_MS) {
			throw new Error(`timer schedule "${schedule}" is shorter than 1s (minimum 1000ms)`);
		}
		if (durationMs > MAX_DATE_MS || !Number.isFinite(nowMs + durationMs) || nowMs + durationMs > MAX_DATE_MS) {
			throw new Error(`timer schedule "${schedule}" exceeds maximum representable date`);
		}
		return { kind: "interval", expr: schedule, everyMs: durationMs };
	}
	const fields = schedule.split(/\s+/);
	if (fields.length !== 5) {
		throw new Error(
			`timer schedule "${schedule}" is neither a Go duration (e.g. 5m, 1h30m) nor a 5-field cron expression`,
		);
	}
	const cron = parseCron(schedule);
	// Verify the expression actually fires before accepting the subscription.
	nextCronTime(cron, nowMs);
	return { kind: "cron", expr: schedule, cron };
}

function nextFireFor(schedule: TimerSchedule, afterMs: number): number {
	if (schedule.kind === "interval") {
		const next = afterMs + schedule.everyMs;
		if (!Number.isFinite(next) || Math.abs(next) > MAX_DATE_MS) {
			throw new Error(`timer schedule "${schedule.expr}" exceeds maximum representable date`);
		}
		return next;
	}
	return nextCronTime(schedule.cron, afterMs);
}

export interface TimerHandleLike {
	ref?(): unknown;
	unref?(): unknown;
}

export interface TimerFeedOptions {
	id: string;
	schedule: string;
	once?: boolean;
	untilJob?: string;
	delivery?: DeliveryMode;
	onFire: (item: FeedQueueItem) => boolean | void;
	onEnd?: (reason: string) => void;
	now?: () => number;
	nextSeq?: () => number;
	setTimer?: (fn: () => void, delayMs: number) => TimerHandleLike;
	clearTimer?: (handle: TimerHandleLike) => void;
}

export class TimerFeedInstance {
	readonly id: string;
	readonly scheduleExpr: string;
	readonly schedule: TimerSchedule;
	readonly once: boolean;
	readonly untilJob?: string;
	readonly delivery: DeliveryMode;
	readonly startedAt: number;

	private readonly onFire: (item: FeedQueueItem) => boolean | void;
	private readonly onEnd?: (reason: string) => void;
	private readonly now: () => number;
	private readonly nextSeq: () => number;
	private readonly setTimerFn: (fn: () => void, delayMs: number) => TimerHandleLike;
	private readonly clearTimerFn: (handle: TimerHandleLike) => void;

	private timerHandle: TimerHandleLike | null = null;
	private stopped = false;
	private endReason?: string;
	private nextFireAtMs: number;
	private deliveries = 0;
	private wakes = 0;
	private pending = 0;
	private lastError?: string;

	constructor(options: TimerFeedOptions) {
		this.now = options.now ?? (() => Date.now());
		this.nextSeq = options.nextSeq ?? (() => 0);
		this.setTimerFn = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
		this.clearTimerFn = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
		this.startedAt = this.now();
		this.id = options.id;
		this.scheduleExpr = options.schedule.trim();
		this.schedule = parseTimerSchedule(this.scheduleExpr, this.startedAt);
		this.once = options.once === true;
		this.untilJob = options.untilJob;
		this.delivery = options.delivery ?? "steer";
		this.onFire = options.onFire;
		this.onEnd = options.onEnd;
		this.nextFireAtMs = nextFireFor(this.schedule, this.startedAt);
		this.armNext();
	}

	get isActive(): boolean {
		return !this.stopped;
	}

	get nextFireAt(): number | undefined {
		return this.stopped ? undefined : this.nextFireAtMs;
	}

	private armNext(): void {
		if (this.stopped) return;
		const remaining = Math.max(0, this.nextFireAtMs - this.now());
		const delay = Math.min(remaining, MAX_TIMEOUT_MS);
		this.timerHandle = this.setTimerFn(() => this.onTimerTick(), delay);
	}

	private onTimerTick(): void {
		this.timerHandle = null;
		if (this.stopped) return;

		const current = this.now();
		// Re-arm when woken early by the 32-bit setTimeout ceiling.
		if (current < this.nextFireAtMs) {
			this.armNext();
			return;
		}

		const text = `timer fired at ${new Date(current).toISOString()} (schedule: ${this.scheduleExpr})`;
		const item: FeedQueueItem = {
			kind: "feed",
			seq: this.nextSeq(),
			id: this.id,
			feedName: "timer",
			timestamp: current,
			content: renderFeedElement({ feed: "timer", text }),
			delivery: this.delivery,
			onIdle: "wake",
		};

		if (this.once) {
			this.stop("once");
		} else {
			try {
				this.nextFireAtMs = nextFireFor(this.schedule, current);
			} catch (err) {
				this.lastError = err instanceof Error ? err.message : String(err);
				this.stop("error");
			}
		}

		try {
			const accepted = this.onFire(item);
			this.deliveries += 1;
			if (accepted === false) {
				// maxPending: 1 — keep only the latest unaccepted tick.
				this.pending = 1;
			} else {
				this.wakes += 1;
				this.pending = 0;
			}
		} catch (err) {
			this.lastError = err instanceof Error ? err.message : String(err);
			this.pending = 1;
		}

		if (!this.stopped) {
			this.armNext();
		}
	}

	stop(reason = "stopped"): void {
		if (this.stopped) return;
		this.stopped = true;
		this.endReason = reason;
		if (this.timerHandle !== null) {
			this.clearTimerFn(this.timerHandle);
			this.timerHandle = null;
		}
		try {
			this.onEnd?.(reason);
		} catch {
			// Ignore listener errors so stop() never throws during teardown.
		}
	}

	getSummary(): FeedSummary {
		const elapsedMs = Math.max(0, this.now() - this.startedAt);
		return {
			id: this.id,
			name: "timer",
			scopeKind: "timer",
			status: this.stopped ? "stopped" : "running",
			startedAt: this.startedAt,
			elapsedMs,
			once: this.once,
			untilJob: this.untilJob,
			summary: this.stopped
				? `schedule ${this.scheduleExpr} (${this.endReason ?? "stopped"})`
				: `schedule ${this.scheduleExpr}`,
		};
	}

	getInspect(): FeedInspectInfo {
		const summary = this.getSummary();
		const nextIso = this.stopped
			? "none"
			: Number.isFinite(this.nextFireAtMs) && Math.abs(this.nextFireAtMs) <= MAX_DATE_MS
				? new Date(this.nextFireAtMs).toISOString()
				: "invalid";
		return {
			...summary,
			deliveries: this.deliveries,
			wakes: this.wakes,
			maxDeliveries: this.once ? 1 : undefined,
			pending: this.pending,
			lastError: this.lastError,
			detail: `schedule=${this.scheduleExpr} kind=${this.schedule.kind} next=${nextIso}`,
		};
	}
}

export function createTimerFeed(options: TimerFeedOptions): TimerFeedInstance {
	return new TimerFeedInstance(options);
}
