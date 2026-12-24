import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatOutputWithSpill, readBoundedTail } from "./output.ts";
import {
	createNodeProcessPort,
	DEFAULT_AUTO_BG_MS,
	DEFAULT_JOB_TIMEOUT_MS,
	DEFAULT_MAX_JOB_TIMEOUT_MS,
	type JobKind,
	type JobOutcome,
	type ProcessPort,
} from "./types.ts";

const DEFAULT_GRACE_MS = 500;
const MAX_FORMAT_READ_BYTES = 2 * 1024 * 1024;
const HEAD_SLICE_BYTES = 1024 * 1024;
const TAIL_SLICE_BYTES = 1024 * 1024;
const UPDATE_POLL_MS = 250;
const MAX_TIMER_MS = 2_147_483_647;

let runCounter = 0;
let defaultFallbackSpillDir: string | undefined;

export interface BashCompletionResult {
	stdout: string;
	stderr: string;
	formatted: string;
	truncated: boolean;
	elidedLines: number;
	elidedBytes: number;
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	outcome: JobOutcome;
	elapsedMs: number;
	logPath: string;
	stderrPath: string;
	pid: number | undefined;
}

export interface BashRunOptions {
	command: string;
	cwd: string;
	env?: NodeJS.ProcessEnv;
	input?: string;
	timeoutMs?: number;
	maxJobTimeoutMs?: number;
	autoBgMs?: number;
	kind?: JobKind;
	background?: boolean;
	signal?: AbortSignal;
	spillDir?: string;
	maxLines?: number;
	maxBytes?: number;
	onUpdate?: (partial: string) => void;
	onAutoPromote?: (handle: RunningBashHandle) => void;
}

export interface BashRunnerDeps {
	port?: ProcessPort;
	graceMs?: number;
	shell?: string;
	registerActiveForeground?: (handle: RunningBashHandle) => () => void;
}

export interface PromoteResult {
	promoted: boolean;
	alreadyBackground: boolean;
	timeoutMs: number;
}

export interface DetachResult {
	ok: boolean;
	pid?: number;
	error?: string;
}

export interface RunningBashHandle {
	readonly pid: number | undefined;
	readonly kind: JobKind;
	readonly logPath: string;
	readonly stderrPath: string;
	readonly startedAt: number;
	readonly timeoutMs: number;
	readonly autoPromoted: boolean;
	readonly isBackground: boolean;
	readonly completion: Promise<BashCompletionResult>;
	promoteToBackground(): PromoteResult;
	cancel(reason?: "cancelled" | "timed_out"): Promise<void>;
	detach(): DetachResult;
}

export type RunBashResult =
	| { mode: "foreground"; result: BashCompletionResult }
	| { mode: "background"; handle: RunningBashHandle; autoPromoted: boolean };

function resolveShell(preferred?: string): string {
	if (preferred) return preferred;
	if (existsSync("/bin/bash")) return "/bin/bash";
	return "/bin/sh";
}

function getDefaultSpillDir(): string {
	if (defaultFallbackSpillDir === undefined) {
		// Harness-neutral fallback: only the pi adapter brands its own spill
		// dir (packages/pi/src/index.ts); core never names a harness here.
		defaultFallbackSpillDir = join(tmpdir(), "poo-tools", `default-${process.pid}-${randomBytes(6).toString("hex")}`);
	}
	return defaultFallbackSpillDir;
}

function readLogCapped(filePath: string, fallback: string): string {
	let fd: number | undefined;
	try {
		fd = openSync(filePath, "r");
		const size = fstatSync(fd).size;
		if (size === 0) return fallback;
		if (size <= MAX_FORMAT_READ_BYTES) {
			const buf = Buffer.allocUnsafe(size);
			let offset = 0;
			while (offset < size) {
				const n = readSync(fd, buf, offset, size - offset, offset);
				if (n === 0) break;
				offset += n;
			}
			return buf.subarray(0, offset).toString("utf8");
		}
		const headBuf = Buffer.allocUnsafe(HEAD_SLICE_BYTES);
		const headRead = readSync(fd, headBuf, 0, HEAD_SLICE_BYTES, 0);
		const tailBuf = Buffer.allocUnsafe(TAIL_SLICE_BYTES);
		const tailRead = readSync(fd, tailBuf, 0, TAIL_SLICE_BYTES, size - TAIL_SLICE_BYTES);
		const elided = size - headRead - tailRead;
		return `${headBuf.subarray(0, headRead).toString("utf8")}\n... [${elided} bytes omitted from in-memory read] ...\n${tailBuf.subarray(0, tailRead).toString("utf8")}`;
	} catch {
		return fallback;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// ignore close error
			}
		}
	}
}

function safeKillGroup(port: ProcessPort, pid: number, signal: NodeJS.Signals, allowPidFallback = true): void {
	if (pid <= 0) return;
	try {
		port.kill(-pid, signal);
	} catch (err) {
		if (!allowPidFallback) return;
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "ESRCH") {
			// Process may not be a group leader (e.g. fake port or non-detached spawn).
			try {
				port.kill(pid, signal);
			} catch {
				// Already gone.
			}
		}
	}
}

function isGroupAlive(port: ProcessPort, pid: number): boolean {
	if (pid <= 0) return false;
	try {
		return port.isAlive(-pid);
	} catch {
		return false;
	}
}

function isGroupOrPidAlive(port: ProcessPort, pid: number): boolean {
	if (pid <= 0) return false;
	try {
		if (port.isAlive(-pid)) return true;
	} catch {
		// Fall through to direct pid check.
	}
	return port.isAlive(pid);
}

/**
 * Run a bash command with file-backed stdio, optional auto-backgrounding,
 * in-place foreground->background promotion, and oppi SIGINT->SIGKILL teardown.
 */
export async function runBash(options: BashRunOptions, deps?: BashRunnerDeps): Promise<RunBashResult> {
	const port = deps?.port ?? createNodeProcessPort();
	const graceMs = deps?.graceMs ?? DEFAULT_GRACE_MS;
	const shell = resolveShell(deps?.shell);
	const kind: JobKind = options.kind ?? "bounded";
	const maxJobTimeoutMs = options.maxJobTimeoutMs ?? DEFAULT_MAX_JOB_TIMEOUT_MS;
	const autoBgMs = options.autoBgMs ?? DEFAULT_AUTO_BG_MS;
	const spillDir = options.spillDir ?? getDefaultSpillDir();

	const seq = ++runCounter;
	const startedAt = port.now();
	const baseName = `bash-${startedAt}-${seq}`;
	const logPath = join(spillDir, `${baseName}.out.log`);
	const stderrPath = join(spillDir, `${baseName}.err.log`);

	if (options.signal?.aborted) {
		return {
			mode: "foreground",
			result: {
				stdout: "",
				stderr: "",
				formatted: "",
				truncated: false,
				elidedLines: 0,
				elidedBytes: 0,
				exitCode: null,
				signal: null,
				outcome: "cancelled",
				elapsedMs: 0,
				logPath,
				stderrPath,
				pid: undefined,
			},
		};
	}

	mkdirSync(spillDir, { recursive: true, mode: 0o700 });

	let currentTimeoutMs =
		kind === "service"
			? Math.min(maxJobTimeoutMs, Math.max(0, options.timeoutMs ?? 0))
			: Math.min(maxJobTimeoutMs, options.timeoutMs ?? DEFAULT_JOB_TIMEOUT_MS);

	const startInBackground = options.background === true || kind === "service";
	let isBackground = startInBackground;
	let autoPromoted = false;
	let detached = false;
	let settled = false;
	let cancelReason: "cancelled" | "timed_out" | undefined;
	let cancelPromise: Promise<void> | undefined;
	let timeoutTimer: NodeJS.Timeout | undefined;
	let autoBgTimer: NodeJS.Timeout | undefined;
	let updateTimer: NodeJS.Timeout | undefined;
	let unregisterForeground: (() => void) | undefined;
	let resolveMode!: (result: RunBashResult) => void;
	let modeResolved = false;

	const outChunks: Buffer[] = [];
	const errChunks: Buffer[] = [];

	// File-backed stdio guarantees zero dangling pipes for detached daemons/services.
	const outFd = openSync(logPath, "w+");
	let errFd: number;
	try {
		errFd = openSync(stderrPath, "w+");
	} catch (err) {
		try {
			closeSync(outFd);
		} catch {
			// ignore
		}
		throw err;
	}
	const useStdinPipe = kind !== "service" && options.input !== undefined;

	let child;
	try {
		child = port.spawn(shell, ["-c", options.command], {
			cwd: options.cwd,
			env: options.env ?? process.env,
			detached: true,
			stdio: [useStdinPipe ? "pipe" : "ignore", outFd, errFd],
		});
	} finally {
		// Parent closes its fd copies immediately; child holds duplicated descriptors.
		try {
			closeSync(outFd);
		} catch {
			// ignore
		}
		try {
			closeSync(errFd);
		} catch {
			// ignore
		}
	}

	if (useStdinPipe && child.stdin !== null) {
		child.stdin.on("error", () => {
			// Ignore EPIPE if child exits before reading stdin.
		});
		child.stdin.end(options.input);
	}

	// Support fake ProcessPort implementations that expose readable streams directly.
	if (child.stdout !== null) {
		child.stdout.on("data", (chunk: Buffer | string) => {
			const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			outChunks.push(buf);
			if (!isBackground && options.onUpdate !== undefined) {
				options.onUpdate(Buffer.concat(outChunks).toString("utf8"));
			}
		});
	}
	if (child.stderr !== null) {
		child.stderr.on("data", (chunk: Buffer | string) => {
			const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			errChunks.push(buf);
		});
	}

	let resolveExit!: (info: { code: number | null; signal: NodeJS.Signals | null; err?: Error }) => void;
	const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null; err?: Error }>((resolve) => {
		resolveExit = resolve;
	});

	child.onExit((code, signal) => resolveExit({ code, signal }));
	child.onError((err) => resolveExit({ code: null, signal: null, err }));

	const clearTimers = () => {
		if (timeoutTimer !== undefined) {
			clearTimeout(timeoutTimer);
			timeoutTimer = undefined;
		}
		if (autoBgTimer !== undefined) {
			clearTimeout(autoBgTimer);
			autoBgTimer = undefined;
		}
		if (updateTimer !== undefined) {
			clearInterval(updateTimer);
			updateTimer = undefined;
		}
	};

	const onAbort = () => {
		void handle.cancel("cancelled");
	};

	const finishMode = (res: RunBashResult) => {
		if (modeResolved) return;
		modeResolved = true;
		if (unregisterForeground !== undefined) {
			unregisterForeground();
			unregisterForeground = undefined;
		}
		resolveMode(res);
	};

	const scheduleTimeout = (delayMs: number) => {
		if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
		timeoutTimer = undefined;
		if (delayMs <= 0) return;
		timeoutTimer = setTimeout(() => {
			void handle.cancel("timed_out");
		}, Math.min(delayMs, MAX_TIMER_MS));
	};

	const completion: Promise<BashCompletionResult> = exitPromise.then(({ code, signal, err }) => {
		settled = true;
		clearTimers();
		if (options.signal !== undefined) options.signal.removeEventListener("abort", onAbort);
		if (unregisterForeground !== undefined) {
			unregisterForeground();
			unregisterForeground = undefined;
		}

		const elapsedMs = Math.max(0, port.now() - startedAt);
		const streamOut = outChunks.length > 0 ? Buffer.concat(outChunks).toString("utf8") : "";
		const streamErr = errChunks.length > 0 ? Buffer.concat(errChunks).toString("utf8") : "";
		const stdout = readLogCapped(logPath, streamOut);
		let stderr = readLogCapped(stderrPath, streamErr);
		if (err !== undefined) {
			stderr = stderr.length > 0 ? `${stderr}\n${err.message}` : err.message;
		}

		const spillPath = stdout.length === 0 && stderr.length > 0 ? stderrPath : logPath;
		const formattedResult = formatOutputWithSpill(stdout, stderr, spillPath, {
			maxLines: options.maxLines,
			maxBytes: options.maxBytes,
		});

		let outcome: JobOutcome;
		if (cancelReason === "timed_out") outcome = "timed_out";
		else if (cancelReason === "cancelled") outcome = "cancelled";
		else if (err !== undefined || (code !== null && code !== 0) || signal !== null) outcome = "failed";
		else outcome = "completed";

		const result: BashCompletionResult = {
			stdout,
			stderr,
			formatted: formattedResult.text,
			truncated: formattedResult.truncated,
			elidedLines: formattedResult.elidedLines,
			elidedBytes: formattedResult.elidedBytes,
			exitCode: code,
			signal,
			outcome,
			elapsedMs,
			logPath,
			stderrPath,
			pid: child.pid,
		};
		finishMode({ mode: "foreground", result });
		return result;
	});

	const handle: RunningBashHandle = {
		get pid() {
			return child.pid;
		},
		kind,
		logPath,
		stderrPath,
		startedAt,
		get timeoutMs() {
			return currentTimeoutMs;
		},
		get autoPromoted() {
			return autoPromoted;
		},
		get isBackground() {
			return isBackground;
		},
		completion,
		promoteToBackground(): PromoteResult {
			if (isBackground) {
				return { promoted: false, alreadyBackground: true, timeoutMs: currentTimeoutMs };
			}
			if (settled || cancelPromise !== undefined) {
				return { promoted: false, alreadyBackground: false, timeoutMs: currentTimeoutMs };
			}
			isBackground = true;
			if (autoBgTimer !== undefined) {
				clearTimeout(autoBgTimer);
				autoBgTimer = undefined;
			}
			if (updateTimer !== undefined) {
				clearInterval(updateTimer);
				updateTimer = undefined;
			}
			// Once promoted, aborting the current turn must not kill the background job.
			if (options.signal !== undefined) {
				options.signal.removeEventListener("abort", onAbort);
			}
			const elapsed = Math.max(0, port.now() - startedAt);
			const fgBound = currentTimeoutMs > 0 ? currentTimeoutMs : DEFAULT_JOB_TIMEOUT_MS;
			currentTimeoutMs = Math.min(maxJobTimeoutMs, Math.max(2 * fgBound, elapsed + fgBound));
			scheduleTimeout(Math.max(0, currentTimeoutMs - elapsed));
			finishMode({ mode: "background", handle, autoPromoted });
			return { promoted: true, alreadyBackground: false, timeoutMs: currentTimeoutMs };
		},
		cancel(reason: "cancelled" | "timed_out" = "cancelled"): Promise<void> {
			if (detached || settled) return Promise.resolve();
			if (cancelPromise !== undefined) return cancelPromise;
			cancelReason = reason;
			clearTimers();
			cancelPromise = (async () => {
				const pid = child.pid;
				if (pid === undefined) {
					child.kill("SIGKILL");
					await completion;
					return;
				}
				// oppi safe teardown: SIGINT process group first, escalate to SIGKILL if still alive.
				safeKillGroup(port, pid, "SIGINT");
				let graceTimer: NodeJS.Timeout | undefined;
				const exitedInGrace = await Promise.race([
					exitPromise.then(() => true),
					new Promise<boolean>((resolve) => {
						graceTimer = setTimeout(() => resolve(false), graceMs);
					}),
				]);
				if (graceTimer !== undefined) clearTimeout(graceTimer);
				if (!detached) {
					if (!exitedInGrace && !settled && isGroupOrPidAlive(port, pid)) {
						safeKillGroup(port, pid, "SIGKILL");
					} else if (exitedInGrace && isGroupAlive(port, pid)) {
						// Leader exited in graceMs, but process-group grandchildren may still be alive.
						safeKillGroup(port, pid, "SIGKILL", false);
					}
				}
				await completion;
			})();
			return cancelPromise;
		},
		detach(): DetachResult {
			if (kind !== "service") {
				return { ok: false, error: "Only service jobs can be detached." };
			}
			if (settled) {
				return { ok: false, error: "Job has already ended." };
			}
			if (cancelPromise !== undefined) {
				return { ok: false, error: "Job is already stopping." };
			}
			if (detached) {
				return { ok: false, error: "Job is already detached." };
			}
			detached = true;
			clearTimers();
			(child as { unref?: () => void }).unref?.();
			return { ok: true, pid: child.pid };
		},
	};

	const modePromise = new Promise<RunBashResult>((resolve) => {
		resolveMode = resolve;
	});

	if (currentTimeoutMs > 0) {
		scheduleTimeout(currentTimeoutMs);
	}

	if (startInBackground) {
		finishMode({ mode: "background", handle, autoPromoted: false });
		return modePromise;
	}

	if (options.signal !== undefined) {
		if (options.signal.aborted) {
			void handle.cancel("cancelled");
		} else {
			options.signal.addEventListener("abort", onAbort, { once: true });
		}
	}

	if (deps?.registerActiveForeground !== undefined) {
		unregisterForeground = deps.registerActiveForeground(handle);
	}

	if (options.onUpdate !== undefined && child.stdout === null) {
		let lastSent = "";
		updateTimer = setInterval(() => {
			try {
				const tail = readBoundedTail(logPath);
				if (tail.text !== lastSent && tail.text.length > 0) {
					lastSent = tail.text;
					options.onUpdate?.(tail.text);
				}
			} catch {
				// Log may not be flushed yet.
			}
		}, UPDATE_POLL_MS);
	}

	if (autoBgMs > 0) {
		autoBgTimer = setTimeout(() => {
			if (settled || isBackground || cancelPromise !== undefined) return;
			autoPromoted = true;
			const res = handle.promoteToBackground();
			if (res.promoted) {
				options.onAutoPromote?.(handle);
			}
		}, Math.min(autoBgMs, MAX_TIMER_MS));
	}

	return modePromise;
}
