import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, it } from "node:test";
import { runBash, type RunningBashHandle } from "../src/bash-runner.ts";
import type { ProcessPort, SpawnedProcess } from "../src/types.ts";

interface FakeCall {
	pid: number;
	signal: NodeJS.Signals;
}

function createFakePort(opts?: {
	pid?: number;
	ignoreSigint?: boolean;
	startTime?: number;
	groupStaysAliveOnExit?: boolean;
	onSpawn?: (cmd: string, args: string[]) => void;
	onUnref?: () => void;
}) {
	const pid = opts?.pid ?? 4242;
	let alive = true;
	let groupAlive = true;
	let currentTime = opts?.startTime ?? 1_000;
	const kills: FakeCall[] = [];
	const stdout = new PassThrough();
	const stderr = new PassThrough();
	let exitCb: ((code: number | null, signal: NodeJS.Signals | null) => void) | undefined;
	let errorCb: ((err: Error) => void) | undefined;

	const emitExit = (code: number | null, signal: NodeJS.Signals | null) => {
		if (!alive) return;
		alive = false;
		if (!opts?.groupStaysAliveOnExit) groupAlive = false;
		exitCb?.(code, signal);
	};

	const proc: SpawnedProcess & { unref?: () => void } = {
		pid,
		stdout,
		stderr,
		stdin: null,
		onExit(cb) {
			exitCb = cb;
		},
		onError(cb) {
			errorCb = cb;
		},
		unref() {
			opts?.onUnref?.();
		},
		kill(signal = "SIGTERM") {
			kills.push({ pid, signal });
			if (signal === "SIGKILL" || (signal === "SIGINT" && !opts?.ignoreSigint)) {
				emitExit(null, signal);
			}
			return true;
		},
	};

	const port: ProcessPort = {
		spawn(command, args) {
			opts?.onSpawn?.(command, args);
			return proc;
		},
		kill(targetPid, signal) {
			kills.push({ pid: targetPid, signal });
			if (targetPid === -pid) {
				if (!groupAlive) {
					const err = new Error("ESRCH") as NodeJS.ErrnoException;
					err.code = "ESRCH";
					throw err;
				}
				if (signal === "SIGKILL") {
					groupAlive = false;
					emitExit(null, signal);
				} else if (signal === "SIGINT" && !opts?.ignoreSigint) {
					emitExit(null, signal);
				}
				return;
			}
			if (targetPid !== pid || !alive) {
				const err = new Error("ESRCH") as NodeJS.ErrnoException;
				err.code = "ESRCH";
				throw err;
			}
			if (signal === "SIGKILL" || (signal === "SIGINT" && !opts?.ignoreSigint)) {
				emitExit(null, signal);
			}
		},
		isAlive(targetPid) {
			if (targetPid === -pid) return groupAlive;
			return alive && targetPid === pid;
		},
		now() {
			return currentTime;
		},
	};

	return {
		port,
		kills,
		stdout,
		stderr,
		emitExit,
		emitError(err: Error) {
			alive = false;
			errorCb?.(err);
		},
		advance(ms: number) {
			currentTime += ms;
		},
	};
}

const tempDirs: string[] = [];
function makeSpillDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-poo-bash-runner-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("runBash (fake ProcessPort)", () => {
	it("auto-promotes after autoBgMs, extends timeout, and ignores later abort signals", async () => {
		const fake = createFakePort();
		const abort = new AbortController();
		let promotedHandle: RunningBashHandle | undefined;

		const run = await runBash(
			{
				command: "long-job",
				cwd: process.cwd(),
				timeoutMs: 1_000,
				maxJobTimeoutMs: 10_000,
				autoBgMs: 25,
				signal: abort.signal,
				spillDir: makeSpillDir(),
				onAutoPromote(handle) {
					promotedHandle = handle;
				},
			},
			{ port: fake.port, graceMs: 20 },
		);

		assert.equal(run.mode, "background");
		assert.equal(run.autoPromoted, true);
		assert.equal(run.handle.autoPromoted, true);
		assert.equal(run.handle.isBackground, true);
		assert.equal(promotedHandle, run.handle);
		assert.equal(run.handle.timeoutMs, 2_000); // max(2 * 1000, elapsed + 1000)

		// Aborting the foreground turn must not kill the promoted background job.
		abort.abort();
		assert.equal(fake.kills.length, 0);

		fake.stdout.write("finished output\n");
		fake.emitExit(0, null);
		const done = await run.handle.completion;
		assert.equal(done.outcome, "completed");
		assert.equal(done.stdout, "finished output\n");
	});

	it("supports manual promotion via registerActiveForeground", async () => {
		const fake = createFakePort();
		let captured: RunningBashHandle | undefined;
		let unregistered = false;

		const runPromise = runBash(
			{
				command: "manual-promote",
				cwd: process.cwd(),
				timeoutMs: 5_000,
				autoBgMs: 0,
				spillDir: makeSpillDir(),
			},
			{
				port: fake.port,
				registerActiveForeground(handle) {
					captured = handle;
					return () => {
						unregistered = true;
					};
				},
			},
		);

		assert.ok(captured !== undefined);
		const first = captured.promoteToBackground();
		assert.equal(first.promoted, true);
		assert.equal(first.alreadyBackground, false);
		assert.equal(first.timeoutMs, 10_000);

		const second = captured.promoteToBackground();
		assert.equal(second.promoted, false);
		assert.equal(second.alreadyBackground, true);

		const run = await runPromise;
		assert.equal(run.mode, "background");
		assert.equal(run.autoPromoted, false);
		assert.equal(unregistered, true);

		fake.emitExit(0, null);
		await run.handle.completion;
	});

	it("sends SIGINT to process group and skips SIGKILL when process exits in grace window", async () => {
		const fake = createFakePort({ pid: 500, ignoreSigint: false });
		const run = await runBash(
			{
				command: "polite-proc",
				cwd: process.cwd(),
				background: true,
				timeoutMs: 0,
				spillDir: makeSpillDir(),
			},
			{ port: fake.port, graceMs: 30 },
		);

		assert.equal(run.mode, "background");
		await run.handle.cancel("cancelled");
		assert.deepEqual(fake.kills, [{ pid: -500, signal: "SIGINT" }]);
		const done = await run.handle.completion;
		assert.equal(done.outcome, "cancelled");
	});

	it("escalates from SIGINT to SIGKILL when process ignores SIGINT", async () => {
		const fake = createFakePort({ pid: 600, ignoreSigint: true });
		const run = await runBash(
			{
				command: "stubborn-proc",
				cwd: process.cwd(),
				background: true,
				timeoutMs: 0,
				spillDir: makeSpillDir(),
			},
			{ port: fake.port, graceMs: 25 },
		);

		assert.equal(run.mode, "background");
		await run.handle.cancel("timed_out");
		assert.deepEqual(fake.kills, [
			{ pid: -600, signal: "SIGINT" },
			{ pid: -600, signal: "SIGKILL" },
		]);
		const done = await run.handle.completion;
		assert.equal(done.outcome, "timed_out");
	});

	it("allows detaching service jobs only once and prevents cancel from killing detached services", async () => {
		const fake = createFakePort({ pid: 777 });

		const bounded = await runBash(
			{
				command: "bounded-cmd",
				cwd: process.cwd(),
				kind: "bounded",
				background: true,
				timeoutMs: 0,
				spillDir: makeSpillDir(),
			},
			{ port: fake.port },
		);
		assert.equal(bounded.mode, "background");
		assert.equal(bounded.handle.detach().ok, false);
		fake.emitExit(0, null);
		await bounded.handle.completion;

		const serviceFake = createFakePort({ pid: 888 });
		const service = await runBash(
			{
				command: "daemon",
				cwd: process.cwd(),
				kind: "service",
				timeoutMs: 0,
				spillDir: makeSpillDir(),
			},
			{ port: serviceFake.port },
		);
		assert.equal(service.mode, "background");
		const d1 = service.handle.detach();
		assert.deepEqual(d1, { ok: true, pid: 888 });
		assert.equal(service.handle.detach().ok, false);

		await service.handle.cancel("cancelled");
		assert.equal(serviceFake.kills.length, 0);
		serviceFake.emitExit(0, null);
		await service.handle.completion;
	});

	it("rejects detach during cancel grace window and calls child.unref() on valid detach", async () => {
		let unrefCount = 0;
		const stoppingFake = createFakePort({ pid: 901, ignoreSigint: true });
		const stopping = await runBash(
			{
				command: "service-stopping",
				cwd: process.cwd(),
				kind: "service",
				timeoutMs: 0,
				spillDir: makeSpillDir(),
			},
			{ port: stoppingFake.port, graceMs: 40 },
		);
		assert.equal(stopping.mode, "background");
		const cancelP = stopping.handle.cancel("timed_out");
		const detachDuringCancel = stopping.handle.detach();
		assert.deepEqual(detachDuringCancel, { ok: false, error: "Job is already stopping." });
		await cancelP;
		const done = await stopping.handle.completion;
		assert.equal(done.outcome, "timed_out");

		const detachFake = createFakePort({
			pid: 902,
			onUnref() {
				unrefCount++;
			},
		});
		const live = await runBash(
			{
				command: "service-live",
				cwd: process.cwd(),
				kind: "service",
				timeoutMs: 0,
				spillDir: makeSpillDir(),
			},
			{ port: detachFake.port },
		);
		assert.equal(live.mode, "background");
		assert.deepEqual(live.handle.detach(), { ok: true, pid: 902 });
		assert.equal(unrefCount, 1);
		detachFake.emitExit(0, null);
		await live.handle.completion;
	});

	it("prefers /bin/bash over non-POSIX $SHELL", async () => {
		const prevShell = process.env.SHELL;
		process.env.SHELL = "/usr/bin/fish";
		let spawnedCmd = "";
		try {
			const fake = createFakePort({
				onSpawn(cmd) {
					spawnedCmd = cmd;
				},
			});
			const run = await runBash(
				{
					command: "echo ok",
					cwd: process.cwd(),
					background: true,
					timeoutMs: 0,
					spillDir: makeSpillDir(),
				},
				{ port: fake.port },
			);
			assert.equal(run.mode, "background");
			assert.ok(spawnedCmd === "/bin/bash" || spawnedCmd === "/bin/sh", `unexpected shell: ${spawnedCmd}`);
			assert.notEqual(spawnedCmd, "/usr/bin/fish");
			fake.emitExit(0, null);
			await run.handle.completion;
		} finally {
			if (prevShell === undefined) delete process.env.SHELL;
			else process.env.SHELL = prevShell;
		}
	});

	it("short-circuits before spawning when AbortSignal is already aborted", async () => {
		let spawnCount = 0;
		const fake = createFakePort({
			onSpawn() {
				spawnCount++;
			},
		});
		const abort = new AbortController();
		abort.abort();
		const run = await runBash(
			{
				command: "should-not-run",
				cwd: process.cwd(),
				signal: abort.signal,
				autoBgMs: 5,
				spillDir: makeSpillDir(),
			},
			{ port: fake.port },
		);
		assert.equal(spawnCount, 0);
		assert.equal(run.mode, "foreground");
		assert.equal(run.result.outcome, "cancelled");
		assert.equal(run.result.pid, undefined);
	});

	it("escalates SIGKILL to process group when leader exits during graceMs but grandchildren survive", async () => {
		const fake = createFakePort({ pid: 650, ignoreSigint: false, groupStaysAliveOnExit: true });
		const run = await runBash(
			{
				command: "leader-exits-fast",
				cwd: process.cwd(),
				background: true,
				timeoutMs: 0,
				spillDir: makeSpillDir(),
			},
			{ port: fake.port, graceMs: 25 },
		);
		assert.equal(run.mode, "background");
		await run.handle.cancel("cancelled");
		assert.deepEqual(fake.kills, [
			{ pid: -650, signal: "SIGINT" },
			{ pid: -650, signal: "SIGKILL" },
		]);
		await run.handle.completion;
	});

	it("does not send signals when pid <= 0", async () => {
		const fake = createFakePort({ pid: 0 });
		const run = await runBash(
			{
				command: "zero-pid",
				cwd: process.cwd(),
				background: true,
				timeoutMs: 0,
				spillDir: makeSpillDir(),
			},
			{ port: fake.port, graceMs: 20 },
		);
		assert.equal(run.mode, "background");
		const cancelP = run.handle.cancel("cancelled");
		setTimeout(() => fake.emitExit(null, "SIGKILL"), 30);
		await cancelP;
		assert.deepEqual(fake.kills, []);
	});

	it("rejects promoteToBackground once cancel has started", async () => {
		const fake = createFakePort({ pid: 700, ignoreSigint: true });
		let captured: RunningBashHandle | undefined;
		const runPromise = runBash(
			{
				command: "cancelling-fg",
				cwd: process.cwd(),
				timeoutMs: 0,
				autoBgMs: 0,
				spillDir: makeSpillDir(),
			},
			{
				port: fake.port,
				graceMs: 30,
				registerActiveForeground(handle) {
					captured = handle;
					return () => {};
				},
			},
		);
		assert.ok(captured !== undefined);
		const cancelP = captured.cancel("cancelled");
		assert.deepEqual(captured.promoteToBackground(), {
			promoted: false,
			alreadyBackground: false,
			timeoutMs: 0,
		});
		await cancelP;
		const run = await runPromise;
		assert.equal(run.mode, "foreground");
		assert.equal(run.result.outcome, "cancelled");
	});

	it("clamps timeoutMs and autoBgMs above 32-bit setTimeout limit", async () => {
		const fake = createFakePort({ pid: 710 });
		let autoPromoted = false;
		const runPromise = runBash(
			{
				command: "huge-timers",
				cwd: process.cwd(),
				timeoutMs: 3_000_000_000,
				maxJobTimeoutMs: 3_000_000_000,
				autoBgMs: 3_000_000_000,
				spillDir: makeSpillDir(),
				onAutoPromote() {
					autoPromoted = true;
				},
			},
			{ port: fake.port, graceMs: 10 },
		);
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(autoPromoted, false);
		assert.equal(fake.kills.length, 0);
		fake.emitExit(0, null);
		const run = await runPromise;
		assert.equal(run.mode, "foreground");
		assert.equal(run.result.outcome, "completed");
	});

	it("creates spillDir with 0700 mode and points stderr-only truncated output at stderrPath", async () => {
		const base = makeSpillDir();
		const nested = join(base, "private-spill");
		const fake = createFakePort({ pid: 720 });
		const runPromise = runBash(
			{
				command: "stderr-only",
				cwd: process.cwd(),
				timeoutMs: 0,
				autoBgMs: 0,
				maxLines: 5,
				spillDir: nested,
			},
			{ port: fake.port },
		);
		const mode = statSync(nested).mode & 0o777;
		assert.equal(mode, 0o700);
		fake.stderr.write(Array.from({ length: 20 }, (_, i) => `err-${i}`).join("\n"));
		fake.emitExit(1, null);
		const run = await runPromise;
		assert.equal(run.mode, "foreground");
		assert.equal(run.result.truncated, true);
		assert.ok(run.result.formatted.includes(`Full output saved to: ${run.result.stderrPath}`));
		assert.ok(!run.result.formatted.includes(`Full output saved to: ${run.result.logPath}`));
	});
});

describe("runBash (real Node subprocess)", () => {
	it("runs foreground command with stdin, strips CR progress noise, and combines stderr", async () => {
		const run = await runBash(
			{
				command: "cat; printf 'step 1\\rstep 2\\n'; printf 'warn\\n' >&2",
				cwd: process.cwd(),
				input: "hello stdin\n",
				autoBgMs: 5_000,
				spillDir: makeSpillDir(),
			},
			{ graceMs: 100 },
		);

		assert.equal(run.mode, "foreground");
		assert.equal(run.result.outcome, "completed");
		assert.equal(run.result.exitCode, 0);
		assert.ok(run.result.formatted.includes("hello stdin\nstep 2\n"));
		assert.ok(!run.result.formatted.includes("step 1\r"));
		assert.ok(run.result.formatted.includes("[stderr]\nwarn\n"));
		assert.ok(readFileSync(run.result.logPath, "utf8").includes("hello stdin"));
	});

	it("cancels a foreground command when AbortSignal fires", async () => {
		const abort = new AbortController();
		const timer = setTimeout(() => abort.abort(), 50);
		try {
			const run = await runBash(
				{
					command: "sleep 10",
					cwd: process.cwd(),
					autoBgMs: 5_000,
					signal: abort.signal,
					spillDir: makeSpillDir(),
				},
				{ graceMs: 100 },
			);
			assert.equal(run.mode, "foreground");
			assert.equal(run.result.outcome, "cancelled");
		} finally {
			clearTimeout(timer);
		}
	});

	it("runs background and service jobs with pure file-backed stdio", async () => {
		const run = await runBash(
			{
				command: "echo service-ready && echo service-err >&2",
				cwd: process.cwd(),
				kind: "service",
				spillDir: makeSpillDir(),
			},
			{ graceMs: 100 },
		);
		assert.equal(run.mode, "background");
		assert.equal(run.autoPromoted, false);
		const done = await run.handle.completion;
		assert.equal(done.outcome, "completed");
		assert.equal(done.stdout.trim(), "service-ready");
		assert.equal(done.stderr.trim(), "service-err");
	});
});
