import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { MAX_LINE_BYTES, type FeedEntry } from "@dougbots/agent-feeds-core";
import { FeedsBridge } from "../src/feeds-bridge.ts";
import type { TimerHandleLike } from "../src/timer-feed.ts";
import { loadConfig, MAX_TIMEOUT_MS, parsePooToolsSettings, type FeedQueueItem, type ProcessPort, type SpawnedProcess } from "../src/types.ts";

class FakeClock {
	nowMs = Date.UTC(2026, 0, 1, 0, 0, 0);
	private nextId = 1;
	private timers = new Map<number, { fn: () => void; fireAt: number }>();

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

interface FakeProcRecord {
	command: string;
	args: string[];
	stdout: PassThrough;
	stderr: PassThrough;
	pid: number;
	signals: NodeJS.Signals[];
	exit: (code: number | null, signal?: NodeJS.Signals | null) => void;
}

class FakeProcessPort implements ProcessPort {
	private nextPid = 10_000;
	readonly procs: FakeProcRecord[] = [];
	readonly kills: Array<{ pid: number; signal: NodeJS.Signals }> = [];
	nowMs = Date.UTC(2026, 0, 1, 0, 0, 0);
	autoExitOnSigterm = true;

	spawn(command: string, args: string[]): SpawnedProcess {
		const stdout = new PassThrough();
		const stderr = new PassThrough();
		const pid = this.nextPid++;
		let exitCb: ((code: number | null, signal: NodeJS.Signals | null) => void) | undefined;
		let errorCb: ((err: Error) => void) | undefined;
		let exited = false;
		const rec: FakeProcRecord = {
			command,
			args,
			stdout,
			stderr,
			pid,
			signals: [],
			exit: (code, signal = null) => {
				if (exited) return;
				exited = true;
				exitCb?.(code, signal);
			},
		};
		this.procs.push(rec);
		return {
			get pid() {
				return pid;
			},
			get stdout() {
				return stdout;
			},
			get stderr() {
				return stderr;
			},
			get stdin() {
				return null;
			},
			onExit(cb) {
				exitCb = cb;
			},
			onError(cb) {
				errorCb = cb;
			},
			kill: (signal = "SIGTERM") => {
				rec.signals.push(signal);
				if (this.autoExitOnSigterm && signal === "SIGTERM") {
					queueMicrotask(() => rec.exit(null, "SIGTERM"));
				} else if (signal === "SIGKILL") {
					queueMicrotask(() => rec.exit(null, "SIGKILL"));
				}
				void errorCb;
				return true;
			},
		};
	}

	kill(pid: number, signal: NodeJS.Signals): void {
		this.kills.push({ pid, signal });
		const targetPid = pid < 0 ? -pid : pid;
		const rec = this.procs.find((p) => p.pid === targetPid);
		if (!rec) {
			const err = new Error("ESRCH") as NodeJS.ErrnoException;
			err.code = "ESRCH";
			throw err;
		}
		rec.signals.push(signal);
		if (this.autoExitOnSigterm && signal === "SIGTERM") {
			queueMicrotask(() => rec.exit(null, "SIGTERM"));
		} else if (signal === "SIGKILL") {
			queueMicrotask(() => rec.exit(null, "SIGKILL"));
		}
	}

	isAlive(): boolean {
		return true;
	}

	now(): number {
		return this.nowMs;
	}
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) {
			throw new Error("timed out waiting for condition");
		}
		await new Promise((r) => setTimeout(r, 10));
	}
}

describe("FeedsBridge — configured @dougbots/agent-feeds-core feeds", () => {
	it("preserves onIdle ('hold' vs 'wake') and delivery mode from loaded FeedEntry definitions", async () => {
		const items: FeedQueueItem[] = [];
		const bridge = new FeedsBridge({
			onFeedItem: (item) => {
				items.push(item);
				return true;
			},
		});

		const entries: FeedEntry[] = [
			{
				name: "wake-feed",
				description: "Urgent feed",
				command: [process.execPath, "-e", 'console.log(JSON.stringify({ text: "wake now", from: "ci" }))'],
				env: {},
				restart: false,
				onIdle: "wake",
				delivery: "steer",
				maxPending: 8,
				optional: false,
				source: "test",
			},
			{
				name: "hold-feed",
				description: "Quiet feed",
				command: [process.execPath, "-e", 'console.log(JSON.stringify({ text: "quiet update", from: "bot" }))'],
				env: {},
				restart: false,
				onIdle: "hold",
				delivery: "followUp",
				maxPending: 8,
				optional: false,
				source: "test",
			},
		];

		try {
			await bridge.start({ sessionId: "sess-1", entries });
			await waitFor(() => items.length === 2);

			const wakeItem = items.find((i) => i.feedName === "wake-feed")!;
			const holdItem = items.find((i) => i.feedName === "hold-feed")!;

			assert.equal(wakeItem.onIdle, "wake");
			assert.equal(wakeItem.delivery, "steer");
			assert.equal(wakeItem.content, '<feed name="wake-feed" from="ci">wake now</feed>');

			assert.equal(holdItem.onIdle, "hold");
			assert.equal(holdItem.delivery, "followUp");
			assert.equal(holdItem.content, '<feed name="hold-feed" from="bot">quiet update</feed>');

			const available = bridge.availableConfiguredFeeds();
			assert.deepEqual(
				available.map((f) => f.name).sort(),
				["hold-feed", "wake-feed"],
			);
			const holdInfo = bridge.inspect("hold-feed");
			assert.equal(holdInfo?.deliveries, 1);
			assert.equal(holdInfo?.wakes, 1);
			assert.match(holdInfo?.detail ?? "", /on_idle=hold/);
		} finally {
			await bridge.stop();
		}
	});

	it("leaves event queued in FeedRunner when onFeedItem returns false", async () => {
		let seen = 0;
		const bridge = new FeedsBridge({
			onFeedItem: () => {
				seen += 1;
				return false;
			},
		});

		const entry: FeedEntry = {
			name: "queued-feed",
			description: "Buffered",
			command: [process.execPath, "-e", 'console.log(JSON.stringify({ text: "buffered" }))'],
			env: {},
			restart: false,
			onIdle: "hold",
			maxPending: 8,
			optional: false,
			source: "test",
		};

		try {
			await bridge.start({ entries: [entry] });
			await waitFor(() => seen === 1);
			const drained = bridge.drain("queued-feed");
			assert.equal(drained.length, 1);
			assert.equal(drained[0]!.text, "buffered");
		} finally {
			await bridge.stop();
		}
	});

	it("unsubscribes optional configured feeds automatically on onJobEnded(jobId)", async () => {
		const bridge = new FeedsBridge({ onFeedItem: () => true });
		const entry: FeedEntry = {
			name: "watcher",
			description: "Optional watcher",
			command: [process.execPath, "-e", "setInterval(() => {}, 10000)"],
			env: {},
			restart: false,
			onIdle: "wake",
			maxPending: 8,
			optional: true,
			scope: { target: { type: "string" } },
			source: "test",
		};

		try {
			await bridge.start({ entries: [entry] });
			const sub = bridge.subscribe({
				feed: "watcher",
				scope: { target: "pr-42" },
				untilJob: "j7",
			});
			assert.equal(sub.ok, true);
			if (!sub.ok) return;
			assert.equal(bridge.activeSubscribedCount(), 1);
			assert.equal(bridge.inspect(sub.id)?.untilJob, "j7");

			bridge.onJobEnded("j8"); // unrelated job
			assert.equal(bridge.activeSubscribedCount(), 1);

			bridge.onJobEnded("j7");
			assert.equal(bridge.activeSubscribedCount(), 0);
			assert.equal(bridge.inspect(sub.id)?.status, "stopped");
		} finally {
			await bridge.stop();
		}
	});
});

describe("FeedsBridge — validation, timers, ad-hoc feeds, and cap", () => {
	it("requires exactly one of feed or command", async () => {
		const bridge = new FeedsBridge({ onFeedItem: () => true });
		await bridge.start({ entries: [] });
		try {
			const neither = bridge.subscribe({});
			assert.equal(neither.ok, false);

			const both = bridge.subscribe({ feed: "timer", command: "echo hi", scope: { schedule: "10s" } });
			assert.equal(both.ok, false);
		} finally {
			await bridge.stop();
		}
	});

	it("manages built-in timer feeds without any manifest entry and supports untilJob + cancel", async () => {
		const clock = new FakeClock();
		const items: FeedQueueItem[] = [];
		const bridge = new FeedsBridge({
			onFeedItem: (item) => {
				items.push(item);
				return true;
			},
			now: clock.now,
			setTimer: clock.setTimer,
			clearTimer: clock.clearTimer,
		});
		await bridge.start({ entries: [] });
		try {
			const sub = bridge.subscribe({ feed: "timer", scope: { schedule: "15s" }, untilJob: "j1" });
			assert.equal(sub.ok, true);
			if (!sub.ok) return;
			assert.equal(sub.scopeKind, "timer");

			clock.advanceBy(30_000);
			assert.equal(items.length, 2);

			bridge.onJobEnded("j1");
			clock.advanceBy(30_000);
			assert.equal(items.length, 2);
			assert.equal(bridge.inspect(sub.id)?.status, "stopped");
		} finally {
			await bridge.stop();
		}
	});

	it("enforces the shared 32-instance cap across configured, timer, and ad-hoc feeds", async () => {
		const clock = new FakeClock();
		const port = new FakeProcessPort();
		const bridge = new FeedsBridge({
			onFeedItem: () => true,
			processPort: port,
			now: clock.now,
			setTimer: clock.setTimer,
			clearTimer: clock.clearTimer,
		});
		const optionalEntry: FeedEntry = {
			name: "opt",
			description: "Optional",
			command: ["sleep", "60"],
			env: {},
			restart: false,
			onIdle: "wake",
			maxPending: 4,
			optional: true,
			scope: { k: { type: "string" } },
			source: "test",
		};
		await bridge.start({ entries: [optionalEntry] });
		try {
			// 12 configured + 10 timer + 10 ad-hoc = 32
			for (let i = 0; i < 12; i++) {
				assert.equal(bridge.subscribe({ feed: "opt", scope: { k: String(i) } }).ok, true);
			}
			for (let i = 0; i < 10; i++) {
				assert.equal(bridge.subscribe({ feed: "timer", scope: { schedule: `${i + 1}m` } }).ok, true);
			}
			for (let i = 0; i < 10; i++) {
				assert.equal(bridge.subscribe({ command: `watch-${i}` }).ok, true);
			}
			assert.equal(bridge.activeSubscribedCount(), 32);

			const overTimer = bridge.subscribe({ feed: "timer", scope: { schedule: "99s" } });
			assert.equal(overTimer.ok, false);
			if (!overTimer.ok) assert.match(overTimer.message, /cap reached \(32\)/);

			const overAdHoc = bridge.subscribe({ command: "watch-extra" });
			assert.equal(overAdHoc.ok, false);
			if (!overAdHoc.ok) assert.match(overAdHoc.message, /cap reached \(32\)/);

			const overConfigured = bridge.subscribe({ feed: "opt", scope: { k: "extra" } });
			assert.equal(overConfigured.ok, false);
			if (!overConfigured.ok) assert.match(overConfigured.message, /cap reached \(32\)/);
		} finally {
			await bridge.stop();
		}
	});

	it("validates maxFeeds and passes it through to FeedRunner as maxSubscribed", async () => {
		for (const bad of [0, -1, 1.5, Number.NaN]) {
			assert.throws(() => new FeedsBridge({ onFeedItem: () => true, maxFeeds: bad }), RangeError);
		}

		// Lower cap (2) applies across all feed kinds.
		const clock = new FakeClock();
		const port = new FakeProcessPort();
		const smallBridge = new FeedsBridge({
			onFeedItem: () => true,
			processPort: port,
			now: clock.now,
			setTimer: clock.setTimer,
			clearTimer: clock.clearTimer,
			maxFeeds: 2,
		});
		const optionalEntry: FeedEntry = {
			name: "opt",
			description: "Optional",
			command: ["sleep", "60"],
			env: {},
			restart: false,
			onIdle: "wake",
			maxPending: 4,
			optional: true,
			scope: { k: { type: "string" } },
			source: "test",
		};
		await smallBridge.start({ entries: [optionalEntry] });
		try {
			assert.equal(smallBridge.subscribe({ feed: "opt", scope: { k: "0" } }).ok, true);
			assert.equal(smallBridge.subscribe({ feed: "timer", scope: { schedule: "1m" } }).ok, true);
			assert.equal(smallBridge.activeSubscribedCount(), 2);

			const third = smallBridge.subscribe({ command: "watch-extra" });
			assert.equal(third.ok, false);
			if (!third.ok) assert.match(third.message, /cap reached \(2\)/);
		} finally {
			await smallBridge.stop();
		}

		// Cap above FeedRunner's default 32 proves maxSubscribed is forwarded.
		const largeBridge = new FeedsBridge({
			onFeedItem: () => true,
			maxFeeds: 33,
		});
		await largeBridge.start({ entries: [optionalEntry] });
		try {
			for (let i = 0; i < 33; i++) {
				const sub = largeBridge.subscribe({ feed: "opt", scope: { k: String(i) } });
				assert.equal(sub.ok, true, `expected configured subscription ${i} to succeed`);
			}
			assert.equal(largeBridge.activeSubscribedCount(), 33);

			const over = largeBridge.subscribe({ feed: "opt", scope: { k: "33" } });
			assert.equal(over.ok, false);
			if (!over.ok) assert.match(over.message, /cap reached \(33\)/);
		} finally {
			await largeBridge.stop();
		}
	});

	it("handles ad-hoc JSON-lines feeds: valid delivery, once, maxDeliveries, malformed output, and cancel teardown", async () => {
		const port = new FakeProcessPort();
		const items: FeedQueueItem[] = [];
		const bridge = new FeedsBridge({
			onFeedItem: (item) => {
				items.push(item);
				return true;
			},
			processPort: port,
		});
		await bridge.start({ entries: [] });
		try {
			// 1. Valid multi-line stream with maxDeliveries = 2
			const subMax = bridge.subscribe({ command: "stream-a", label: "my-stream", maxDeliveries: 2 });
			assert.equal(subMax.ok, true);
			if (!subMax.ok) return;
			const procA = port.procs[0]!;
			procA.stdout.write('{"text":"first","from":"src"}\n\n{"text":"second"}\n');
			await waitFor(() => bridge.inspect(subMax.id)?.status === "ended");
			assert.equal(items.length, 2);
			assert.equal(items[0]!.content, '<feed name="my-stream" from="src">first</feed>');
			assert.equal(items[1]!.content, '<feed name="my-stream">second</feed>');
			assert.ok(procA.signals.includes("SIGTERM"));

			// 2. once = true stops after first delivery
			const subOnce = bridge.subscribe({ command: "stream-once", once: true });
			assert.equal(subOnce.ok, true);
			if (!subOnce.ok) return;
			const procOnce = port.procs[1]!;
			procOnce.stdout.write('{"text":"only-one"}\n{"text":"ignored"}\n');
			await waitFor(() => bridge.inspect(subOnce.id)?.status === "ended");
			assert.equal(items.length, 3);
			assert.equal(bridge.inspect(subOnce.id)?.deliveries, 1);

			// 3. Malformed JSON faults cleanly with malformed_output
			const subBad = bridge.subscribe({ command: "stream-bad" });
			assert.equal(subBad.ok, true);
			if (!subBad.ok) return;
			const procBad = port.procs[2]!;
			procBad.stdout.write("not json at all\n");
			await waitFor(() => bridge.inspect(subBad.id)?.status === "faulted");
			assert.match(bridge.inspect(subBad.id)?.lastError ?? "", /malformed_output/);
			assert.ok(procBad.signals.includes("SIGTERM"));

			// 4. Cancel sends SIGTERM to process group and waits for exit
			const subCancel = bridge.subscribe({ command: "stream-cancel" });
			assert.equal(subCancel.ok, true);
			if (!subCancel.ok) return;
			const procCancel = port.procs[3]!;
			const cancelRes = await bridge.cancel(subCancel.id);
			assert.equal(cancelRes.ok, true);
			assert.ok(port.kills.some((k) => k.pid === -procCancel.pid && k.signal === "SIGTERM"));
			assert.equal(bridge.inspect(subCancel.id)?.status, "stopped");
		} finally {
			await bridge.stop();
		}
	});

	it("waits for onClose before finalizing ad-hoc feeds so exit-before-stdout-drain does not drop records or stderr", async () => {
		const spawned: Array<{
			stdout: PassThrough;
			stderr: PassThrough;
			emitExit: (code: number | null, signal?: NodeJS.Signals | null) => void;
			emitClose: (code: number | null, signal?: NodeJS.Signals | null) => void;
		}> = [];
		const port: ProcessPort = {
			spawn() {
				const stdout = new PassThrough();
				const stderr = new PassThrough();
				let exitCb: ((code: number | null, signal: NodeJS.Signals | null) => void) | undefined;
				let closeCb: ((code: number | null, signal: NodeJS.Signals | null) => void) | undefined;
				spawned.push({
					stdout,
					stderr,
					emitExit: (code, signal = null) => exitCb?.(code, signal),
					emitClose: (code, signal = null) => closeCb?.(code, signal),
				});
				return {
					pid: 20_000 + spawned.length,
					stdout,
					stderr,
					stdin: null,
					onExit(cb) {
						exitCb = cb;
					},
					onClose(cb) {
						closeCb = cb;
					},
					onError() {
						// unused
					},
					kill() {
						return true;
					},
				};
			},
			kill() {
				// no-op
			},
			isAlive() {
				return false;
			},
			now: () => Date.now(),
		};

		const items: FeedQueueItem[] = [];
		const bridge = new FeedsBridge({
			onFeedItem: (item) => {
				items.push(item);
				return true;
			},
			processPort: port,
		});
		await bridge.start({ entries: [] });
		try {
			// Clean exit where exit fires before stdout delivers the line.
			const okSub = bridge.subscribe({ command: "fast-printf", once: true });
			assert.equal(okSub.ok, true);
			if (!okSub.ok) return;
			const okProc = spawned[0]!;
			okProc.emitExit(0);
			assert.equal(bridge.inspect(okSub.id)?.status, "running");
			okProc.stdout.write('{"text":"adhoc_ping","from":"smoke"}\n');
			okProc.stdout.end();
			okProc.emitClose(0);
			await waitFor(() => bridge.inspect(okSub.id)?.status === "ended");
			assert.equal(items.length, 1);
			assert.equal(items[0]!.content, '<feed name="ad-hoc-1" from="smoke">adhoc_ping</feed>');

			// Non-zero exit where exit fires before stderr finishes draining.
			const errSub = bridge.subscribe({ command: "fast-fail" });
			assert.equal(errSub.ok, true);
			if (!errSub.ok) return;
			const errProc = spawned[1]!;
			errProc.emitExit(2);
			assert.equal(bridge.inspect(errSub.id)?.status, "running");
			errProc.stderr.write("boom details\n");
			errProc.stderr.end();
			errProc.emitClose(2);
			await waitFor(() => bridge.inspect(errSub.id)?.status === "faulted");
			assert.equal(bridge.inspect(errSub.id)?.lastError, "exited 2: boom details");
		} finally {
			await bridge.stop();
		}
	});

	it("pipes input to stdin for ad-hoc feeds and filters unsubscribed optional templates in listActiveAndRecent", async () => {
		const items: FeedQueueItem[] = [];
		const bridge = new FeedsBridge({
			onFeedItem: (item) => {
				items.push(item);
				return true;
			},
		});
		const optionalEntry: FeedEntry = {
			name: "gh-ci",
			description: "GitHub CI watch",
			command: [process.execPath, "-e", "setInterval(() => {}, 10000)"],
			env: {},
			restart: false,
			onIdle: "wake",
			maxPending: 4,
			optional: true,
			scope: { pr: { type: "string" }, repo: { type: "string" } },
			source: "test",
		};

		await bridge.start({ entries: [optionalEntry] });
		try {
			assert.equal(bridge.listActiveAndRecent().length, 0);
			const available = bridge.availableSubscribableFeeds();
			assert.deepEqual(
				available.map((entry) => ({ name: entry.name, scopeFields: entry.scopeFields })),
				[
					{ name: "gh-ci", scopeFields: ["pr", "repo"] },
					{ name: "timer", scopeFields: ["schedule"] },
				],
			);

			const sub = bridge.subscribe({ command: "cat", input: '{"text":"from-stdin"}\n', once: true });
			assert.equal(sub.ok, true);
			if (!sub.ok) return;
			await waitFor(() => items.length === 1);
			assert.equal(items[0]!.content, '<feed name="ad-hoc-1">from-stdin</feed>');
			assert.equal(bridge.listActiveAndRecent().length, 1);
		} finally {
			await bridge.stop();
		}
	});
});

describe("FeedsBridge & config — review regression tests", () => {
	it("clamps timeout settings above MAX_TIMEOUT_MS and rejects non-safe integers", () => {
		const over = "3000000000";
		const envCfg = loadConfig({
			PI_POO_AUTO_BG_MS: over,
			PI_POO_JOB_TIMEOUT_MS: over,
			PI_POO_MAX_JOB_TIMEOUT_MS: over,
		}, undefined, { envPrefix: "PI_POO_" });
		assert.equal(envCfg.autoBgMs, MAX_TIMEOUT_MS);
		assert.equal(envCfg.jobTimeoutMs, MAX_TIMEOUT_MS);
		assert.equal(envCfg.maxJobTimeoutMs, MAX_TIMEOUT_MS);

		const unsafe = loadConfig({
			PI_POO_AUTO_BG_MS: "1e100",
			PI_POO_JOB_TIMEOUT_MS: "9007199254740993",
		}, undefined, { envPrefix: "PI_POO_" });
		assert.equal(unsafe.autoBgMs, 120_000);
		assert.equal(unsafe.jobTimeoutMs, 1_800_000);

		const parsed = parsePooToolsSettings({
			autoBgMs: 3_000_000_000,
			jobTimeoutMs: Number.MAX_SAFE_INTEGER + 10,
			maxJobTimeoutMs: 2_500_000_000,
		});
		assert.equal(parsed.autoBgMs, MAX_TIMEOUT_MS);
		assert.equal(parsed.jobTimeoutMs, undefined);
		assert.equal(parsed.maxJobTimeoutMs, MAX_TIMEOUT_MS);
	});

	it("aborts start() when stop() runs while loadManifests is pending", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-poo-feeds-race-"));
		const marker = join(dir, "leaked");
		const manifestPath = join(dir, "feeds.json");
		const generatedManifest = JSON.stringify({
			version: 1,
			feeds: {
				"always-on-leak": {
					description: "Should never start after stop()",
					command: [
						process.execPath,
						"-e",
						`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");`,
					],
				},
			},
		});
		const wrapperScript = `setTimeout(() => process.stdout.write(${JSON.stringify(generatedManifest)}), 120);`;
		writeFileSync(
			manifestPath,
			JSON.stringify({
				version: 1,
				feeds: {},
				commands: [[process.execPath, "-e", wrapperScript]],
			}),
		);

		const bridge = new FeedsBridge({ onFeedItem: () => true });
		try {
			const startPromise = bridge.start({ manifestPaths: [manifestPath] });
			// Give loadManifests a tick to spawn the slow manifest command, then interrupt with stop().
			await new Promise((r) => setTimeout(r, 20));
			await bridge.stop();
			await startPromise;

			// Allow time for any leaked child to have run its marker write.
			await new Promise((r) => setTimeout(r, 150));
			assert.equal(bridge.availableConfiguredFeeds().length, 0);
			assert.equal(bridge.list().length, 0);
			assert.equal(existsSync(marker), false);
		} finally {
			await bridge.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("finalizes ad-hoc feed via post-exit drain timer when onExit fires without onClose", async () => {
		let stdoutDestroyed = false;
		let stderrDestroyed = false;
		let emitExit!: (code: number | null, signal?: NodeJS.Signals | null) => void;
		const stdout = new PassThrough();
		const stderr = new PassThrough();
		const origStdoutDestroy = stdout.destroy.bind(stdout);
		const origStderrDestroy = stderr.destroy.bind(stderr);
		stdout.destroy = ((err?: Error) => {
			stdoutDestroyed = true;
			return origStdoutDestroy(err);
		}) as typeof stdout.destroy;
		stderr.destroy = ((err?: Error) => {
			stderrDestroyed = true;
			return origStderrDestroy(err);
		}) as typeof stderr.destroy;

		const port: ProcessPort = {
			spawn() {
				let exitCb: ((code: number | null, signal: NodeJS.Signals | null) => void) | undefined;
				emitExit = (code, signal = null) => exitCb?.(code, signal);
				return {
					pid: 30_001,
					stdout,
					stderr,
					stdin: null,
					onExit(cb) {
						exitCb = cb;
					},
					onClose() {
						// Intentionally never fires (simulates grandchild holding stdout/stderr open).
					},
					onError() {
						// unused
					},
					kill() {
						return true;
					},
				};
			},
			kill() {
				// no-op
			},
			isAlive: () => false,
			now: () => Date.now(),
		};

		const bridge = new FeedsBridge({ onFeedItem: () => true, processPort: port });
		await bridge.start({ entries: [] });
		try {
			const sub = bridge.subscribe({ command: "grandchild-holder" });
			assert.equal(sub.ok, true);
			if (!sub.ok) return;

			emitExit(0);
			assert.equal(bridge.inspect(sub.id)?.status, "running");

			await waitFor(() => bridge.inspect(sub.id)?.status === "ended", 1_500);
			assert.equal(stdoutDestroyed, true);
			assert.equal(stderrDestroyed, true);
			assert.equal(bridge.activeSubscribedCount(), 0);
		} finally {
			await bridge.stop();
		}
	});

	it("handles ad-hoc stdout/stderr error events, oversized no-newline chunks, and split multibyte UTF-8 buffers", async () => {
		const procs: Array<{
			pid: number;
			stdout: PassThrough;
			stderr: PassThrough;
			emitExit: (code: number | null, signal?: NodeJS.Signals | null) => void;
		}> = [];
		const port: ProcessPort = {
			spawn() {
				const stdout = new PassThrough();
				const stderr = new PassThrough();
				// Simulate a custom ProcessPort that ignores setEncoding and emits raw Buffer chunks.
				stdout.setEncoding = (() => stdout) as typeof stdout.setEncoding;
				const pid = 40_001 + procs.length;
				let exitCb: ((code: number | null, signal: NodeJS.Signals | null) => void) | undefined;
				const rec = {
					pid,
					stdout,
					stderr,
					emitExit: (code: number | null, signal: NodeJS.Signals | null = null) => {
						exitCb?.(code, signal);
					},
				};
				procs.push(rec);
				return {
					pid,
					stdout,
					stderr,
					stdin: null,
					onExit(cb) {
						exitCb = cb;
					},
					onError() {
						// unused
					},
					kill(signal = "SIGTERM") {
						queueMicrotask(() => rec.emitExit(null, signal));
						return true;
					},
				};
			},
			kill(pid, signal) {
				const target = procs.find((p) => p.pid === Math.abs(pid));
				if (target) {
					queueMicrotask(() => target.emitExit(null, signal));
				}
			},
			isAlive: () => false,
			now: () => Date.now(),
		};

		const items: FeedQueueItem[] = [];
		const bridge = new FeedsBridge({
			onFeedItem: (item) => {
				items.push(item);
				return true;
			},
			processPort: port,
		});
		await bridge.start({ entries: [] });
		try {
			// 1. stdout error event faults cleanly without crashing.
			const subOutErr = bridge.subscribe({ command: "stdout-err" });
			assert.equal(subOutErr.ok, true);
			if (!subOutErr.ok) return;
			procs[0]!.stdout.emit("error", new Error("broken stdout"));
			assert.equal(bridge.inspect(subOutErr.id)?.status, "faulted");
			assert.match(bridge.inspect(subOutErr.id)?.lastError ?? "", /stdout error: broken stdout/);

			// 2. stderr error event faults cleanly without crashing.
			const subErrErr = bridge.subscribe({ command: "stderr-err" });
			assert.equal(subErrErr.ok, true);
			if (!subErrErr.ok) return;
			procs[1]!.stderr.emit("error", new Error("broken stderr"));
			assert.equal(bridge.inspect(subErrErr.id)?.status, "faulted");
			assert.match(bridge.inspect(subErrErr.id)?.lastError ?? "", /stderr error: broken stderr/);

			// 3. Oversized no-newline chunk faults immediately without throwing or retaining unbounded buffer.
			const subHuge = bridge.subscribe({ command: "huge-line" });
			assert.equal(subHuge.ok, true);
			if (!subHuge.ok) return;
			procs[2]!.stdout.emit("data", Buffer.alloc(MAX_LINE_BYTES + 1024, 0x61));
			assert.equal(bridge.inspect(subHuge.id)?.status, "faulted");
			assert.match(bridge.inspect(subHuge.id)?.lastError ?? "", /exceeds .* bytes/);

			// 4. Split multibyte UTF-8 Buffer chunks decode cleanly without replacement characters.
			const subUtf8 = bridge.subscribe({ command: "utf8-split" });
			assert.equal(subUtf8.ok, true);
			if (!subUtf8.ok) return;
			const lineBuf = Buffer.from('{"text":"hi 🚀 ok"}\n', "utf8");
			const rocketIdx = lineBuf.indexOf(Buffer.from("🚀", "utf8"));
			assert.ok(rocketIdx > 0);
			procs[3]!.stdout.emit("data", lineBuf.subarray(0, rocketIdx + 2));
			procs[3]!.stdout.emit("data", lineBuf.subarray(rocketIdx + 2));
			assert.equal(items.length, 1);
			assert.equal(items[0]!.content, '<feed name="ad-hoc-4">hi 🚀 ok</feed>');
		} finally {
			await bridge.stop();
		}
	});

	it("clears stale untilJob when re-subscribing to an inactive configured feed", async () => {
		const bridge = new FeedsBridge({ onFeedItem: () => true });
		const entry: FeedEntry = {
			name: "watcher",
			description: "Optional watcher",
			command: [process.execPath, "-e", "setInterval(() => {}, 10000)"],
			env: {},
			restart: false,
			onIdle: "wake",
			maxPending: 8,
			optional: true,
			scope: { target: { type: "string" } },
			source: "test",
		};

		try {
			await bridge.start({ entries: [entry] });
			const first = bridge.subscribe({ feed: "watcher", scope: { target: "pr-9" }, untilJob: "j1" });
			assert.equal(first.ok, true);
			if (!first.ok) return;
			assert.equal(bridge.inspect(first.id)?.untilJob, "j1");

			bridge.onJobEnded("j1");
			assert.equal(bridge.inspect(first.id)?.status, "stopped");

			const second = bridge.subscribe({ feed: "watcher", scope: { target: "pr-9" } });
			assert.equal(second.ok, true);
			if (!second.ok) return;
			assert.equal(second.id, first.id);
			assert.equal(bridge.inspect(second.id)?.untilJob, undefined);

			bridge.onJobEnded("j1");
			assert.equal(bridge.activeSubscribedCount(), 1);
		} finally {
			await bridge.stop();
		}
	});
});
