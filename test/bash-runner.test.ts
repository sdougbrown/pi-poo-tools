import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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
}) {
	const pid = opts?.pid ?? 4242;
	let alive = true;
	let currentTime = opts?.startTime ?? 1_000;
	const kills: FakeCall[] = [];
	const stdout = new PassThrough();
	const stderr = new PassThrough();
	let exitCb: ((code: number | null, signal: NodeJS.Signals | null) => void) | undefined;
	let errorCb: ((err: Error) => void) | undefined;

	const emitExit = (code: number | null, signal: NodeJS.Signals | null) => {
		if (!alive) return;
		alive = false;
		exitCb?.(code, signal);
	};

	const proc: SpawnedProcess = {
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
		kill(signal = "SIGTERM") {
			kills.push({ pid, signal });
			if (signal === "SIGKILL" || (signal === "SIGINT" && !opts?.ignoreSigint)) {
				emitExit(null, signal);
			}
			return true;
		},
	};

	const port: ProcessPort = {
		spawn() {
			return proc;
		},
		kill(targetPid, signal) {
			kills.push({ pid: targetPid, signal });
			const matches = targetPid === pid || targetPid === -pid;
			if (!matches || !alive) {
				const err = new Error("ESRCH") as NodeJS.ErrnoException;
				err.code = "ESRCH";
				throw err;
			}
			if (signal === "SIGKILL" || (signal === "SIGINT" && !opts?.ignoreSigint)) {
				emitExit(null, signal);
			}
		},
		isAlive(targetPid) {
			return alive && (targetPid === pid || targetPid === -pid);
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
