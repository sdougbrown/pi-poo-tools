import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { JobManager } from "../src/job-manager.ts";
import {
	loadConfig,
	type FeedInspectInfo,
	type FeedProvider,
	type FeedSummary,
	type JobResultPayload,
	type PooToolsConfig,
} from "../src/types.ts";

function makeConfig(overrides: Partial<PooToolsConfig> = {}): PooToolsConfig {
	return { ...loadConfig({}), ...overrides };
}

function makeFakeTimers() {
	let nextHandle = 1;
	const scheduled = new Map<number, { fn: () => void; ms: number; cleared: boolean }>();
	return {
		scheduled,
		setTimer(fn: () => void, ms: number) {
			const id = nextHandle++;
			scheduled.set(id, { fn, ms, cleared: false });
			return id as unknown as ReturnType<typeof setTimeout>;
		},
		clearTimer(handle: ReturnType<typeof setTimeout>) {
			const entry = scheduled.get(handle as unknown as number);
			if (entry) entry.cleared = true;
		},
		fireAll() {
			for (const entry of scheduled.values()) {
				if (!entry.cleared) entry.fn();
			}
		},
	};
}

function makeFakeFeedProvider(initial: FeedInspectInfo[] = []): FeedProvider & {
	endedJobs: string[];
	cancelledIds: string[];
	items: Map<string, FeedInspectInfo>;
} {
	const items = new Map<string, FeedInspectInfo>();
	for (const item of initial) items.set(item.id, { ...item });
	const endedJobs: string[] = [];
	const cancelledIds: string[] = [];
	return {
		items,
		endedJobs,
		cancelledIds,
		list(): FeedSummary[] {
			return [...items.values()].map(({ id, name, scopeKind, status, startedAt, elapsedMs, once, untilJob, summary }) => ({
				id,
				name,
				scopeKind,
				status,
				startedAt,
				elapsedMs,
				once,
				untilJob,
				summary,
			}));
		},
		inspect(id: string): FeedInspectInfo | undefined {
			const found = items.get(id);
			return found ? { ...found } : undefined;
		},
		async cancel(id: string) {
			if (!items.has(id)) {
				return { ok: false, message: `jobs: unknown job or feed "${id}".` };
			}
			cancelledIds.push(id);
			items.delete(id);
			return { ok: true, message: `Feed ${id} was cancelled.` };
		},
		onJobEnded(jobId: string) {
			endedJobs.push(jobId);
		},
	};
}

const tempDirs: string[] = [];
function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-poo-jobs-test-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("JobManager registration and counts", () => {
	it("assigns monotonic ids and enforces maxRunning", () => {
		const mgr = new JobManager({ config: makeConfig({ maxRunning: 2 }) });
		const r1 = mgr.registerJob({ tool: "bash", kind: "bounded", command: "sleep 1" });
		const r2 = mgr.registerJob({ tool: "bash", kind: "service", command: "node srv.js" });
		assert.equal(r1.ok, true);
		assert.equal(r2.ok, true);
		assert.equal(r1.record.id, "j1");
		assert.equal(r2.record.id, "j2");

		const r3 = mgr.registerJob({ tool: "bash", kind: "bounded", command: "echo hi" });
		assert.equal(r3.ok, false);
		assert.equal(r3.reason, "max_running");
		assert.match(r3.message, /2\/2/);

		mgr.completeJob({ id: "j1", outcome: "completed", exitCode: 0 });
		const r4 = mgr.registerJob({ tool: "bash", kind: "bounded", command: "echo ok" });
		assert.equal(r4.ok, true);
		assert.equal(r4.record.id, "j3");
	});

	it("refuses duplicate running jobs with the same callKey until completed", () => {
		const mgr = new JobManager({ config: makeConfig() });
		const first = mgr.registerJob({ tool: "bash", kind: "bounded", command: "npm test", callKey: "bash:npm test" });
		assert.equal(first.ok, true);

		const dup = mgr.registerJob({ tool: "bash", kind: "bounded", command: "npm test", callKey: "bash:npm test" });
		assert.equal(dup.ok, false);
		assert.equal(dup.reason, "duplicate");
		assert.equal(dup.existingJobId, "j1");
		assert.match(dup.message, /j1/);

		mgr.completeJob({ id: "j1", outcome: "completed", exitCode: 0 });
		const retry = mgr.registerJob({ tool: "bash", kind: "bounded", command: "npm test", callKey: "bash:npm test" });
		assert.equal(retry.ok, true);
		assert.equal(retry.record.id, "j2");
	});

	it("excludes service jobs from runningBlockingCount", () => {
		const feeds = makeFakeFeedProvider([
			{ id: "f1", name: "timer", scopeKind: "timer", status: "running", elapsedMs: 500 },
		]);
		const mgr = new JobManager({ config: makeConfig(), feedProvider: feeds });
		mgr.registerJob({ tool: "bash", kind: "service", command: "vite", detachable: true });
		assert.equal(mgr.runningBlockingCount(), 0);
		assert.deepEqual(mgr.runningBlockingIds(), []);
		assert.deepEqual(mgr.runningCounts(), { bounded: 0, service: 1, feeds: 1 });

		mgr.registerJob({ tool: "bash", kind: "bounded", command: "cargo test" });
		assert.equal(mgr.runningBlockingCount(), 1);
		assert.deepEqual(mgr.runningBlockingIds(), ["j2"]);
		assert.deepEqual(mgr.runningCounts(), { bounded: 1, service: 1, feeds: 1 });
	});

	it("counts only active feed statuses in runningCounts", () => {
		const feeds = makeFakeFeedProvider([
			{ id: "f1", name: "a", scopeKind: "configured", status: "starting" },
			{ id: "f2", name: "b", scopeKind: "configured", status: "running" },
			{ id: "f3", name: "c", scopeKind: "configured", status: "restarting" },
			{ id: "f4", name: "d", scopeKind: "configured", status: "suspended" },
			{ id: "f5", name: "e", scopeKind: "configured", status: "stopped" },
			{ id: "f6", name: "f", scopeKind: "timer", status: "cancelled" },
			{ id: "f7", name: "g", scopeKind: "ad-hoc", status: "ended" },
			{ id: "f8", name: "h", scopeKind: "ad-hoc", status: "faulted" },
		]);
		const mgr = new JobManager({ config: makeConfig(), feedProvider: feeds });
		assert.deepEqual(mgr.runningCounts(), { bounded: 0, service: 0, feeds: 4 });
	});
});

describe("JobManager duration warnings and completion", () => {
	it("fires one-shot duration warning at 90% of timeout for bounded jobs only", () => {
		let now = 1000;
		const timers = makeFakeTimers();
		const warnings: Array<{ id: string; elapsedMs: number; timeoutMs: number }> = [];
		const mgr = new JobManager({
			config: makeConfig(),
			now: () => now,
			setTimer: timers.setTimer,
			clearTimer: timers.clearTimer,
			onDurationWarning: (info) => warnings.push(info),
		});

		mgr.registerJob({ tool: "bash", kind: "bounded", command: "long", timeoutMs: 10_000 });
		mgr.registerJob({ tool: "bash", kind: "service", command: "srv", timeoutMs: 10_000 });
		assert.equal(timers.scheduled.size, 1);
		assert.equal(timers.scheduled.get(1)?.ms, 9_000);

		now = 10_000;
		timers.fireAll();
		timers.fireAll();
		assert.deepEqual(warnings, [{ id: "j1", elapsedMs: 9_000, timeoutMs: 10_000 }]);
	});

	it("clears warning timer on completion and notifies feedProvider.onJobEnded", () => {
		const timers = makeFakeTimers();
		const feeds = makeFakeFeedProvider();
		const completed: JobResultPayload[] = [];
		const mgr = new JobManager({
			config: makeConfig(),
			feedProvider: feeds,
			setTimer: timers.setTimer,
			clearTimer: timers.clearTimer,
			onDurationWarning: () => {
				throw new Error("should not warn after completion");
			},
			onJobCompleted: (payload) => completed.push(payload),
		});

		mgr.registerJob({ tool: "bash", kind: "bounded", command: "build", timeoutMs: 10_000 });
		const payload = mgr.completeJob({
			id: "j1",
			outcome: "completed",
			exitCode: 0,
			stdout: "ok",
		});
		assert.ok(payload);
		assert.equal(timers.scheduled.get(1)?.cleared, true);
		assert.deepEqual(feeds.endedJobs, ["j1"]);
		assert.equal(completed.length, 1);
		assert.equal(completed[0]?.stdout, "ok");

		// Second completion call is idempotent (ignored).
		const dup = mgr.completeJob({ id: "j1", outcome: "failed", exitCode: 1 });
		assert.equal(dup, undefined);
		assert.equal(completed.length, 1);
		assert.deepEqual(feeds.endedJobs, ["j1"]);
	});
});

describe("JobManager actions and validation", () => {
	it("validates action and job parameter combinations", async () => {
		const mgr = new JobManager({ config: makeConfig() });

		const unknown = await mgr.executeAction({ action: "bogus" });
		assert.equal(unknown.isError, true);

		const listWithJob = await mgr.executeAction({ action: "list", job: "j1" });
		assert.equal(listWithJob.isError, true);

		const inspectMissing = await mgr.executeAction({ action: "inspect" });
		assert.equal(inspectMissing.isError, true);

		const cancelMissing = await mgr.executeAction({ action: "cancel" });
		assert.equal(cancelMissing.isError, true);

		const detachMissing = await mgr.executeAction({ action: "detach" });
		assert.equal(detachMissing.isError, true);
	});

	it("lists bounded jobs, services, and feeds uniformly", async () => {
		const now = 5_000;
		const feeds = makeFakeFeedProvider([
			{
				id: "f1",
				name: "timer",
				scopeKind: "timer",
				status: "running",
				startedAt: 2_000,
				once: true,
				untilJob: "j1",
			},
		]);
		const mgr = new JobManager({ config: makeConfig(), feedProvider: feeds, now: () => now });

		const empty = await new JobManager({ config: makeConfig() }).executeAction();
		assert.equal(empty.isError, undefined);
		assert.match(empty.text, /no background jobs or feeds/i);

		mgr.registerJob({ tool: "bash", kind: "bounded", command: "npm test", description: "run tests" });
		mgr.registerJob({ tool: "bash", kind: "service", command: "vite", detachable: true });

		const list = await mgr.executeAction();
		assert.equal(list.isError, undefined);
		assert.match(list.text, /j1 · bash · bounded · running · run tests/);
		assert.match(list.text, /j2 · bash · service · running · vite/);
		assert.match(list.text, /f1 · feed\(timer\) · timer · running · once · until_job=j1/);
		assert.match(list.text, /Do not poll/);
	});

	it("inspects job bounded tail, stderr, and feed metadata", async () => {
		const dir = makeTempDir();
		const outPath = join(dir, "out.log");
		const errPath = join(dir, "err.log");
		const lines = Array.from({ length: 60 }, (_, i) => `line-${i + 1}`);
		writeFileSync(outPath, `${lines.join("\n")}\n`, "utf8");
		writeFileSync(errPath, "warn: deprecated\n", "utf8");

		const feeds = makeFakeFeedProvider([
			{
				id: "f1",
				name: "ci-events",
				scopeKind: "ad-hoc",
				status: "running",
				elapsedMs: 12_300,
				once: false,
				untilJob: "j1",
				deliveries: 3,
				maxDeliveries: 256,
				wakes: 2,
				pending: 1,
				lastError: "none",
				detail: "watching build",
			},
		]);
		const mgr = new JobManager({ config: makeConfig(), feedProvider: feeds, tailMaxLines: 5 });
		mgr.registerJob({
			tool: "bash",
			kind: "service",
			command: "npm run dev",
			logPath: outPath,
			stderrPath: errPath,
			pid: 4242,
			detachable: true,
		});

		const jobInspect = await mgr.executeAction({ action: "inspect", job: "j1" });
		assert.equal(jobInspect.isError, undefined);
		assert.match(jobInspect.text, /job: j1/);
		assert.match(jobInspect.text, /kind: service/);
		assert.match(jobInspect.text, /detachable: true/);
		assert.match(jobInspect.text, /pid: 4242/);
		assert.match(jobInspect.text, /line-60/);
		assert.doesNotMatch(jobInspect.text, /line-1\n/);
		assert.match(jobInspect.text, /\[stderr\]\nwarn: deprecated/);

		const feedInspect = await mgr.executeAction({ action: "inspect", job: "f1" });
		assert.equal(feedInspect.isError, undefined);
		assert.match(feedInspect.text, /feed: f1/);
		assert.match(feedInspect.text, /name: ci-events/);
		assert.match(feedInspect.text, /scope: ad-hoc/);
		assert.match(feedInspect.text, /deliveries: 3\/256/);
		assert.match(feedInspect.text, /wakes: 2/);
		assert.match(feedInspect.text, /pending: 1/);
		assert.match(feedInspect.text, /until_job: j1/);
		assert.match(feedInspect.text, /detail: watching build/);
	});

	it("cancels jobs and feeds via unified cancel action", async () => {
		const cancelled: string[] = [];
		const feeds = makeFakeFeedProvider([
			{ id: "f1", name: "timer", scopeKind: "timer", status: "running" },
		]);
		const mgr = new JobManager({ config: makeConfig(), feedProvider: feeds });
		mgr.registerJob({
			tool: "bash",
			kind: "bounded",
			command: "sleep 60",
			handle: {
				cancel: () => {
					cancelled.push("j1");
				},
			},
		});

		const jobCancel = await mgr.executeAction({ action: "cancel", job: "j1" });
		assert.equal(jobCancel.isError, undefined);
		assert.deepEqual(cancelled, ["j1"]);

		// Duplicate cancel refused while cancellation is in progress.
		const dupCancel = await mgr.executeAction({ action: "cancel", job: "j1" });
		assert.equal(dupCancel.isError, true);

		const feedCancel = await mgr.executeAction({ action: "cancel", job: "f1" });
		assert.equal(feedCancel.isError, undefined);
		assert.deepEqual(feeds.cancelledIds, ["f1"]);

		const unknownCancel = await mgr.executeAction({ action: "cancel", job: "j999" });
		assert.equal(unknownCancel.isError, true);
	});
});

describe("JobManager atomic detach", () => {
	it("allows single-claim detach on service jobs and blocks concurrent detach/cancel/complete", async () => {
		const feeds = makeFakeFeedProvider();
		const completed: JobResultPayload[] = [];
		let releaseDetach!: () => void;
		let detachCalls = 0;
		const mgr = new JobManager({
			config: makeConfig(),
			feedProvider: feeds,
			onJobCompleted: (payload) => completed.push(payload),
		});

		mgr.registerJob({
			tool: "bash",
			kind: "service",
			command: "node server.js",
			pid: 9001,
			detachable: true,
			logPath: "/tmp/server.log",
			handle: {
				detach: async () => {
					detachCalls++;
					await new Promise<void>((resolve) => {
						releaseDetach = resolve;
					});
					return { ok: true, pid: 9001 };
				},
				cancel: () => {
					throw new Error("cancel must not run during detach");
				},
			},
		});

		const p1 = mgr.executeAction({ action: "detach", job: "j1" });
		const p2 = mgr.executeAction({ action: "detach", job: "j1" });
		const pCancel = mgr.executeAction({ action: "cancel", job: "j1" });
		const [r2, rCancel] = await Promise.all([p2, pCancel]);
		assert.equal(r2.isError, true);
		assert.equal(rCancel.isError, true);

		releaseDetach();
		const r1 = await p1;
		assert.equal(r1.isError, undefined);
		assert.equal(detachCalls, 1);
		assert.match(r1.text, /PID 9001/);
		assert.match(r1.text, /kill 9001/);
		assert.equal(mgr.getJob("j1")?.status, "detached");
		assert.deepEqual(feeds.endedJobs, ["j1"]);

		// Late completion must be ignored after detach.
		const late = mgr.completeJob({ id: "j1", outcome: "completed", exitCode: 0 });
		assert.equal(late, undefined);
		assert.equal(completed.length, 0);
	});

	it("reverts claim when detach handle fails and rejects bounded jobs and feeds", async () => {
		const feeds = makeFakeFeedProvider([
			{ id: "f1", name: "timer", scopeKind: "timer", status: "running" },
		]);
		let cancelled = false;
		const mgr = new JobManager({ config: makeConfig(), feedProvider: feeds });
		mgr.registerJob({ tool: "bash", kind: "bounded", command: "make" });
		mgr.registerJob({
			tool: "bash",
			kind: "service",
			command: "srv",
			detachable: true,
			handle: {
				detach: () => ({ ok: false, error: "not ready" }),
				cancel: () => {
					cancelled = true;
				},
			},
		});

		const boundedDetach = await mgr.executeAction({ action: "detach", job: "j1" });
		assert.equal(boundedDetach.isError, true);

		const feedDetach = await mgr.executeAction({ action: "detach", job: "f1" });
		assert.equal(feedDetach.isError, true);

		const failedDetach = await mgr.executeAction({ action: "detach", job: "j2" });
		assert.equal(failedDetach.isError, true);
		assert.match(failedDetach.text, /not ready/);
		assert.equal(mgr.getJob("j2")?.status, "running");

		await mgr.shutdown();
		assert.equal(cancelled, true);
	});
});

describe("JobManager repeated-poll guard", () => {
	it("refuses consecutive unchanged list polls and resets on other tool call or turn boundary", async () => {
		const mgr = new JobManager({ config: makeConfig() });
		mgr.registerJob({ tool: "bash", kind: "bounded", command: "npm test" });

		const first = await mgr.executeAction({ action: "list" });
		assert.equal(first.isError, undefined);

		const repeat = await mgr.executeAction({ action: "list" });
		assert.equal(repeat.isError, true);
		assert.match(repeat.text, /refused repeated poll/i);

		mgr.noteOtherToolCall();
		const afterTool = await mgr.executeAction({ action: "list" });
		assert.equal(afterTool.isError, undefined);

		const repeat2 = await mgr.executeAction({ action: "list" });
		assert.equal(repeat2.isError, true);

		mgr.noteTurnBoundary();
		const afterTurn = await mgr.executeAction({ action: "list" });
		assert.equal(afterTurn.isError, undefined);
	});

	it("refuses unchanged bounded inspect even as elapsed grows, allows new output, exempts services and ended jobs", async () => {
		let now = 1_000;
		const dir = makeTempDir();
		const logPath = join(dir, "job.log");
		writeFileSync(logPath, "step 1\n", "utf8");

		const mgr = new JobManager({ config: makeConfig(), now: () => now });
		mgr.registerJob({ tool: "bash", kind: "bounded", command: "build", logPath });
		mgr.registerJob({ tool: "bash", kind: "service", command: "srv", logPath, detachable: true });

		const i1 = await mgr.executeAction({ action: "inspect", job: "j1" });
		assert.equal(i1.isError, undefined);

		// Advance clock with no new output: still refused.
		now = 25_000;
		const i2 = await mgr.executeAction({ action: "inspect", job: "j1" });
		assert.equal(i2.isError, true);
		assert.match(i2.text, /unchanged/i);

		// New output clears the fingerprint mismatch.
		writeFileSync(logPath, "step 1\nstep 2\n", "utf8");
		const i3 = await mgr.executeAction({ action: "inspect", job: "j1" });
		assert.equal(i3.isError, undefined);
		assert.match(i3.text, /step 2/);

		// Service jobs are exempt from repeated-poll refusal.
		const s1 = await mgr.executeAction({ action: "inspect", job: "j2" });
		const s2 = await mgr.executeAction({ action: "inspect", job: "j2" });
		assert.equal(s1.isError, undefined);
		assert.equal(s2.isError, undefined);

		// Ended bounded jobs are exempt from repeated-poll refusal.
		mgr.completeJob({ id: "j1", outcome: "completed", exitCode: 0 });
		const e1 = await mgr.executeAction({ action: "inspect", job: "j1" });
		const e2 = await mgr.executeAction({ action: "inspect", job: "j1" });
		assert.equal(e1.isError, undefined);
		assert.equal(e2.isError, undefined);
	});
});

describe("JobManager shutdown", () => {
	it("cancels running contained jobs and non-detached services, skipping detached jobs", async () => {
		const cancelled: string[] = [];
		const timers = makeFakeTimers();
		const mgr = new JobManager({
			config: makeConfig(),
			setTimer: timers.setTimer,
			clearTimer: timers.clearTimer,
			onDurationWarning: () => {},
		});

		mgr.registerJob({
			tool: "bash",
			kind: "bounded",
			command: "build",
			timeoutMs: 10_000,
			handle: { cancel: () => { cancelled.push("j1"); } },
		});
		mgr.registerJob({
			tool: "bash",
			kind: "service",
			command: "contained-srv",
			detachable: true,
			handle: { cancel: () => { cancelled.push("j2"); } },
		});
		mgr.registerJob({
			tool: "bash",
			kind: "service",
			command: "detached-srv",
			pid: 777,
			detachable: true,
			handle: {
				detach: () => ({ ok: true, pid: 777 }),
				cancel: () => { cancelled.push("j3"); },
			},
		});

		await mgr.executeAction({ action: "detach", job: "j3" });
		await mgr.shutdown();
		assert.deepEqual(cancelled.sort(), ["j1", "j2"]);
		assert.equal(timers.scheduled.get(1)?.cleared, true);
	});

	it("respects keepRunning: true without cancelling jobs", async () => {
		const cancelled: string[] = [];
		const timers = makeFakeTimers();
		const mgr = new JobManager({
			config: makeConfig(),
			setTimer: timers.setTimer,
			clearTimer: timers.clearTimer,
			onDurationWarning: () => {},
		});

		mgr.registerJob({
			tool: "bash",
			kind: "bounded",
			command: "build",
			timeoutMs: 10_000,
			handle: { cancel: () => { cancelled.push("j1"); } },
		});

		await mgr.shutdown({ keepRunning: true });
		assert.deepEqual(cancelled, []);
		assert.equal(mgr.getJob("j1")?.status, "running");
		assert.equal(timers.scheduled.get(1)?.cleared, true);
	});

	it("rolls back claim when handle.cancel throws and completes jobs without cancel handle", async () => {
		let shouldThrow = true;
		const mgr = new JobManager({ config: makeConfig() });
		mgr.registerJob({
			tool: "bash",
			kind: "bounded",
			command: "flaky-cancel",
			handle: {
				cancel: async () => {
					if (shouldThrow) throw new Error("boom");
				},
			},
		});
		mgr.registerJob({
			tool: "bash",
			kind: "bounded",
			command: "no-handle",
		});

		const failedCancel = await mgr.executeAction({ action: "cancel", job: "j1" });
		assert.equal(failedCancel.isError, true);
		assert.match(failedCancel.text, /boom/);

		// Claim rolled back so retry succeeds.
		shouldThrow = false;
		const retryCancel = await mgr.executeAction({ action: "cancel", job: "j1" });
		assert.equal(retryCancel.isError, undefined);

		// Missing cancel handle marks job ended/cancelled instead of wedging running.
		const noHandleCancel = await mgr.executeAction({ action: "cancel", job: "j2" });
		assert.equal(noHandleCancel.isError, undefined);
		assert.equal(mgr.getJob("j2")?.status, "ended");
		assert.equal(mgr.getJob("j2")?.outcome, "cancelled");
	});

	it("awaits in-flight cancellations in shutdown and closes handle-less jobs cleanly", async () => {
		let finishCancel!: () => void;
		let cancelDone = false;
		const mgr = new JobManager({ config: makeConfig() });
		mgr.registerJob({
			tool: "bash",
			kind: "bounded",
			command: "slow-cancel",
			handle: {
				cancel: () =>
					new Promise<void>((resolve) => {
						finishCancel = () => {
							cancelDone = true;
							resolve();
						};
					}),
			},
		});
		mgr.registerJob({
			tool: "bash",
			kind: "bounded",
			command: "missing-handle",
		});

		const cancelP = mgr.executeAction({ action: "cancel", job: "j1" });
		let shutdownResolved = false;
		const shutdownP = mgr.shutdown().then(() => {
			shutdownResolved = true;
		});

		await new Promise((resolve) => setTimeout(resolve, 10));
		assert.equal(shutdownResolved, false);
		assert.equal(mgr.getJob("j2")?.status, "ended");
		assert.equal(mgr.getJob("j2")?.outcome, "cancelled");

		finishCancel();
		await Promise.all([cancelP, shutdownP]);
		assert.equal(cancelDone, true);
		assert.equal(shutdownResolved, true);
	});

	it("refuses to attach a handle in updateJob after claim is closed or cancelled", async () => {
		let lateCancelled = false;
		const mgr = new JobManager({ config: makeConfig() });
		mgr.registerJob({ tool: "bash", kind: "bounded", command: "slow-spawn" });
		const cancelP = mgr.executeAction({ action: "cancel", job: "j1" });
		await cancelP;
		// Even if still running, register a second job and cancel with an async handle.
		let release!: () => void;
		mgr.registerJob({
			tool: "bash",
			kind: "bounded",
			command: "inflight",
			handle: {
				cancel: () =>
					new Promise<void>((resolve) => {
						release = resolve;
					}),
			},
		});
		const inflightCancel = mgr.executeAction({ action: "cancel", job: "j2" });
		const updated = mgr.updateJob("j2", {
			handle: {
				cancel: () => {
					lateCancelled = true;
				},
			},
		});
		assert.equal(updated, undefined);
		release();
		await inflightCancel;
		await mgr.shutdown();
		assert.equal(lateCancelled, false);
	});

	it("clamps duration warning timer delay to 32-bit max", () => {
		const timers = makeFakeTimers();
		const mgr = new JobManager({
			config: makeConfig(),
			setTimer: timers.setTimer,
			clearTimer: timers.clearTimer,
			onDurationWarning: () => {},
		});
		mgr.registerJob({
			tool: "bash",
			kind: "bounded",
			command: "very-long",
			timeoutMs: 4_000_000_000,
		});
		assert.equal(timers.scheduled.get(1)?.ms, 2_147_483_647);
	});
});
