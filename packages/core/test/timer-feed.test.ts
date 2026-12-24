import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
	createTimerFeed,
	nextCronTime,
	parseCron,
	parseDurationMs,
	parseTimerSchedule,
	type TimerHandleLike,
} from "../src/timer-feed.ts";
import type { FeedQueueItem } from "../src/types.ts";

class FakeClock {
	nowMs: number;
	private nextId = 1;
	private timers = new Map<number, { fn: () => void; fireAt: number }>();

	constructor(startMs: number) {
		this.nowMs = startMs;
	}

	now = (): number => this.nowMs;

	setTimer = (fn: () => void, delayMs: number): TimerHandleLike => {
		const id = this.nextId++;
		this.timers.set(id, { fn, fireAt: this.nowMs + delayMs });
		return { ref: () => id } as TimerHandleLike;
	};

	clearTimer = (handle: TimerHandleLike): void => {
		const id = handle.ref?.() as number | undefined;
		if (id !== undefined) this.timers.delete(id);
	};

	get pendingCount(): number {
		return this.timers.size;
	}

	advanceBy(ms: number): void {
		const target = this.nowMs + ms;
		while (true) {
			let earliestId: number | undefined;
			let earliestAt = Infinity;
			for (const [id, entry] of this.timers.entries()) {
				if (entry.fireAt <= target && entry.fireAt < earliestAt) {
					earliestAt = entry.fireAt;
					earliestId = id;
				}
			}
			if (earliestId === undefined) break;
			const entry = this.timers.get(earliestId)!;
			this.timers.delete(earliestId);
			this.nowMs = entry.fireAt;
			entry.fn();
		}
		this.nowMs = target;
	}
}

describe("parseDurationMs", () => {
	it("parses simple and compound Go-style durations", () => {
		assert.equal(parseDurationMs("500ms"), 500);
		assert.equal(parseDurationMs("1s"), 1_000);
		assert.equal(parseDurationMs("30s"), 30_000);
		assert.equal(parseDurationMs("5m"), 300_000);
		assert.equal(parseDurationMs("2m30s"), 150_000);
		assert.equal(parseDurationMs("1h30m"), 5_400_000);
		assert.equal(parseDurationMs("1h2m3s4ms"), 3_723_004);
		assert.equal(parseDurationMs("1.5s"), 1_500);
		assert.equal(parseDurationMs("0"), 0);
		assert.equal(parseDurationMs(" 10s "), 10_000);
	});

	it("rejects empty, negative, unknown-unit, or malformed durations", () => {
		assert.equal(parseDurationMs(""), null);
		assert.equal(parseDurationMs("   "), null);
		assert.equal(parseDurationMs("-5s"), null);
		assert.equal(parseDurationMs("5d"), null);
		assert.equal(parseDurationMs("10"), null);
		assert.equal(parseDurationMs("1m garbage"), null);
		assert.equal(parseDurationMs("*/5 * * * *"), null);
	});
});

describe("parseCron and nextCronTime", () => {
	it("handles *, */n, ranges, step without range, lists, and Sunday 0/7", () => {
		const cron = parseCron("5/15 9-11,14 * * 0,7");
		assert.deepEqual([...cron.minute], [5, 20, 35, 50]);
		assert.deepEqual([...cron.hour], [9, 10, 11, 14]);
		assert.equal(cron.domStar, true);
		assert.equal(cron.dowStar, false);
		assert.deepEqual([...cron.dow], [0]);

		const stepStar = parseCron("*/20 0 * * *");
		assert.deepEqual([...stepStar.minute], [0, 20, 40]);

		const rangeStep = parseCron("0 8-16/4 * * 1-5");
		assert.deepEqual([...rangeStep.hour], [8, 12, 16]);
		assert.deepEqual([...rangeStep.dow], [1, 2, 3, 4, 5]);
	});

	it("computes nextCronTime strictly after afterMs on a minute boundary", () => {
		const cron = parseCron("*/15 * * * *");
		const base = new Date(2026, 0, 10, 10, 15, 0, 500).getTime();
		const next = new Date(nextCronTime(cron, base));
		assert.equal(next.getFullYear(), 2026);
		assert.equal(next.getMonth(), 0);
		assert.equal(next.getDate(), 10);
		assert.equal(next.getHours(), 10);
		assert.equal(next.getMinutes(), 30);
		assert.equal(next.getSeconds(), 0);
	});

	it("uses OR semantics when both dom and dow are restricted", () => {
		// 2026-01-12 is Monday (dow=1), 2026-01-15 is Thursday (dom=15).
		const cron = parseCron("0 9 15 * 1");
		const beforeMonday = new Date(2026, 0, 11, 12, 0, 0).getTime();
		const first = new Date(nextCronTime(cron, beforeMonday));
		assert.equal(first.getDate(), 12); // matched dow=1

		const second = new Date(nextCronTime(cron, first.getTime()));
		assert.equal(second.getDate(), 15); // matched dom=15
	});

	it("handles leap-day cron schedule without stalling", () => {
		const cron = parseCron("0 9 29 2 *");
		const start = new Date(2025, 0, 1, 0, 0, 0).getTime();
		const next = new Date(nextCronTime(cron, start));
		assert.equal(next.getFullYear(), 2028);
		assert.equal(next.getMonth(), 1);
		assert.equal(next.getDate(), 29);
		assert.equal(next.getHours(), 9);
		assert.equal(next.getMinutes(), 0);
	});

	it("rejects invalid cron expressions", () => {
		assert.throws(() => parseCron("0 9 * *"), /5 fields/);
		assert.throws(() => parseCron("60 * * * *"), /outside 0-59/);
		assert.throws(() => parseCron("* 24 * * *"), /outside 0-23/);
		assert.throws(() => parseCron("* * 0 * *"), /outside 1-31/);
		assert.throws(() => parseCron("*/0 * * * *"), /positive integer/);
		assert.throws(() => parseCron("10-5 * * * *"), /outside 0-59/);
		assert.throws(() => parseCron("1,,2 * * * *"), /empty item/);
		assert.throws(() => parseTimerSchedule("0 0 31 2 *", Date.now()), /does not fire/);
	});
});

describe("parseTimerSchedule", () => {
	it("enforces minimum 1s for duration schedules", () => {
		assert.throws(() => parseTimerSchedule("500ms"), /shorter than 1s/);
		assert.throws(() => parseTimerSchedule("0s"), /shorter than 1s/);
		assert.deepEqual(parseTimerSchedule("1s"), { kind: "interval", expr: "1s", everyMs: 1_000 });
	});

	it("rejects empty or unrecognized schedules", () => {
		assert.throws(() => parseTimerSchedule(""), /required/);
		assert.throws(() => parseTimerSchedule("every tuesday"), /neither a Go duration/);
	});

	it("rejects huge duration schedules exceeding ECMAScript Date max", () => {
		assert.throws(() => parseTimerSchedule("9999999999999h"), /maximum representable date/);
		assert.throws(
			() =>
				createTimerFeed({
					id: "feed:timer[schedule=9999999999999h]",
					schedule: "9999999999999h",
					onFire: () => true,
				}),
			/maximum representable date/,
		);
	});
});

describe("TimerFeedInstance", () => {
	it("fires repeating interval ticks as wake <feed name=\"timer\"> elements", () => {
		const clock = new FakeClock(Date.UTC(2026, 0, 1, 0, 0, 0));
		const items: FeedQueueItem[] = [];
		const timer = createTimerFeed({
			id: "feed:timer[schedule=30s]",
			schedule: "30s",
			onFire: (item) => {
				items.push(item);
				return true;
			},
			now: clock.now,
			setTimer: clock.setTimer,
			clearTimer: clock.clearTimer,
			nextSeq: () => items.length + 1,
		});

		assert.equal(timer.isActive, true);
		clock.advanceBy(29_999);
		assert.equal(items.length, 0);

		clock.advanceBy(1);
		assert.equal(items.length, 1);
		assert.equal(items[0]!.feedName, "timer");
		assert.equal(items[0]!.onIdle, "wake");
		assert.equal(items[0]!.delivery, "steer");
		assert.match(items[0]!.content, /^<feed name="timer">timer fired at .* \(schedule: 30s\)<\/feed>$/);

		clock.advanceBy(60_000);
		assert.equal(items.length, 3);

		const inspect = timer.getInspect();
		assert.equal(inspect.deliveries, 3);
		assert.equal(inspect.wakes, 3);
		assert.equal(inspect.pending, 0);
		assert.equal(inspect.status, "running");

		timer.stop("cancelled");
		assert.equal(timer.isActive, false);
		assert.equal(clock.pendingCount, 0);
		clock.advanceBy(120_000);
		assert.equal(items.length, 3);
	});

	it("stops automatically after first tick when once=true", () => {
		const clock = new FakeClock(Date.UTC(2026, 0, 1, 0, 0, 0));
		const items: FeedQueueItem[] = [];
		let endReason: string | undefined;
		const timer = createTimerFeed({
			id: "feed:timer[schedule=10s;once]",
			schedule: "10s",
			once: true,
			onFire: (item) => {
				items.push(item);
				return true;
			},
			onEnd: (reason) => {
				endReason = reason;
			},
			now: clock.now,
			setTimer: clock.setTimer,
			clearTimer: clock.clearTimer,
		});

		clock.advanceBy(10_000);
		assert.equal(items.length, 1);
		assert.equal(timer.isActive, false);
		assert.equal(endReason, "once");
		assert.equal(clock.pendingCount, 0);

		clock.advanceBy(30_000);
		assert.equal(items.length, 1);
	});

	it("caps pending at 1 when consumer rejects ticks", () => {
		const clock = new FakeClock(Date.UTC(2026, 0, 1, 0, 0, 0));
		const timer = createTimerFeed({
			id: "feed:timer[schedule=5s]",
			schedule: "5s",
			onFire: () => false,
			now: clock.now,
			setTimer: clock.setTimer,
			clearTimer: clock.clearTimer,
		});

		clock.advanceBy(15_000);
		const info = timer.getInspect();
		assert.equal(info.deliveries, 3);
		assert.equal(info.wakes, 0);
		assert.equal(info.pending, 1);
		timer.stop();
	});

	it("re-arms cleanly across Node's 32-bit setTimeout ceiling for distant cron schedules", () => {
		// Jump ~40 days ahead to the 1st of next-next month.
		const start = new Date(2026, 0, 1, 0, 0, 0).getTime();
		const clock = new FakeClock(start);
		const items: FeedQueueItem[] = [];
		const timer = createTimerFeed({
			id: "feed:timer[schedule=0 0 1 3 *]",
			schedule: "0 0 1 3 *",
			onFire: (item) => {
				items.push(item);
				return true;
			},
			now: clock.now,
			setTimer: clock.setTimer,
			clearTimer: clock.clearTimer,
		});

		const march1 = new Date(2026, 2, 1, 0, 0, 0).getTime();
		clock.advanceBy(march1 - start - 1);
		assert.equal(items.length, 0);
		clock.advanceBy(1);
		assert.equal(items.length, 1);
		timer.stop();
	});

	it("swallows errors thrown by onEnd during stop() and never throws RangeError in getInspect()", () => {
		const clock = new FakeClock(8.64e15 - 2_000);
		const timer = createTimerFeed({
			id: "feed:timer[schedule=1s]",
			schedule: "1s",
			onFire: () => true,
			onEnd: () => {
				throw new Error("boom in onEnd");
			},
			now: clock.now,
			setTimer: clock.setTimer,
			clearTimer: clock.clearTimer,
		});

		assert.doesNotThrow(() => timer.getInspect());
		// Firing at 8.64e15 - 1000 schedules next = 8.64e15 (still valid).
		clock.advanceBy(1_000);
		assert.equal(timer.isActive, true);
		assert.doesNotThrow(() => timer.getInspect());

		// Firing at 8.64e15 pushes next past MAX_DATE_MS; timer stops cleanly and swallows onEnd error.
		assert.doesNotThrow(() => clock.advanceBy(1_000));
		assert.equal(timer.isActive, false);
		assert.match(timer.getInspect().lastError ?? "", /maximum representable date/);
		assert.match(timer.getInspect().detail ?? "", /next=none/);
	});
});
