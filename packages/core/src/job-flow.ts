/**
 * The host-neutral spine of the bash/job tool flow, shared by the pi and
 * OpenCode adapters. Hosts resolve `command` vs `saved`, then call
 * {@link prepareJobInvocation} (sleep guard, launch classification, timeout
 * clamping, callKey identity, pre-registration), run {@link runBash}
 * themselves (progress and foreground registration are host-shaped), and
 * hand the resulting background handle to {@link attachBackgroundJob}.
 * Keeping the decision logic here means a change to job semantics — guard
 * thresholds, timeout clamping, duplicate-callKey behavior, detach rules —
 * lands in both hosts at once.
 */
import {
	formatAutoPromotedText,
	formatDuplicateJobText,
	formatSleepBlockedReason,
	formatStartedJobText,
	summarizeCommand,
} from "./coaching.ts";
import type { JobManager } from "./job-manager.ts";
import type { JobKind } from "./types.ts";
import type { RunningBashHandle } from "./bash-runner.ts";
import { checkSleepOrNoop, classifyBashLaunch, type BashLaunchClassification } from "./shell-guard.ts";

/** Host-neutral sleep-guard decision: blocked with a coaching reason while a
 * blocking job is running and the command looks like a sleep or no-op. */
export function checkSleepGuard(
	rawCommand: string,
	jobManager: { runningBlockingCount(): number; runningBlockingIds(): string[] },
	config: { sleepThresholdS: number },
): string | undefined {
	if (rawCommand.length === 0 || jobManager.runningBlockingCount() === 0 || config.sleepThresholdS <= 0) {
		return undefined;
	}
	const check = checkSleepOrNoop(rawCommand, config.sleepThresholdS);
	if (!check.blocked) return undefined;
	return formatSleepBlockedReason(check.kind, check.detail, jobManager.runningBlockingIds());
}

/** The kill/detach surface the JobManager gets for a running bash handle:
 * without it, cancel only marks the record while the process runs on. */
export function buildBashControlHandle(handle: RunningBashHandle) {
	return {
		cancel: (reason?: "cancelled" | "timed_out") => handle.cancel(reason),
		detach: () => handle.detach(),
		pid: handle.pid,
		timeoutMs: handle.timeoutMs,
	};
}

export interface PreparedJob {
	launch: BashLaunchClassification;
	effectiveKind: JobKind;
	startInBackground: boolean;
	summary: string;
	timeoutMs: number;
	callKey: string;
	preRegisteredJobId?: string;
}

export type PrepareJobResult = { ok: false; text: string } | { ok: true; job: PreparedJob };

/** Sleep guard, launch classification, kind/timeout computation, and
 * pre-registration with duplicate-callKey handling — everything before the
 * process starts. */
export function prepareJobInvocation(options: {
	commandToRun: string;
	guardSource: string;
	callIdentity: string;
	description?: string;
	background?: boolean;
	timeoutSeconds?: number;
	/** Tool label in job records and the callKey prefix ("bash" for pi, "job" for opencode). */
	tool: string;
	config: { jobTimeoutMs: number; maxJobTimeoutMs: number; autoBgMs: number; sleepThresholdS: number };
	jobManager: JobManager;
}): PrepareJobResult {
	const sleepBlocked = checkSleepGuard(options.guardSource, options.jobManager, options.config);
	if (sleepBlocked !== undefined) return { ok: false, text: sleepBlocked };

	const launch = classifyBashLaunch(options.commandToRun);
	const effectiveKind: JobKind = launch.kind === "service" ? "service" : "bounded";
	const startInBackground = options.background === true || launch.kind === "background" || launch.kind === "service";
	const summary = summarizeCommand(launch.originalCommand, options.description);
	const requestedTimeoutMs =
		typeof options.timeoutSeconds === "number" && Number.isFinite(options.timeoutSeconds) && options.timeoutSeconds > 0
			? Math.min(options.config.maxJobTimeoutMs, Math.round(options.timeoutSeconds * 1000))
			: undefined;
	const timeoutMs =
		effectiveKind === "service" ? (requestedTimeoutMs ?? 0) : (requestedTimeoutMs ?? options.config.jobTimeoutMs);
	const callKey = `${options.tool}:${effectiveKind}:${options.callIdentity}`;

	let preRegisteredJobId: string | undefined;
	if (startInBackground) {
		const reg = options.jobManager.registerJob({
			tool: options.tool,
			kind: effectiveKind,
			command: launch.command,
			description: summary,
			timeoutMs,
			detachable: effectiveKind === "service",
			callKey,
		});
		if (!reg.ok) {
			const text =
				reg.reason === "duplicate" && reg.existingJobId
					? formatDuplicateJobText(reg.existingJobId, summary)
					: reg.message;
			return { ok: false, text };
		}
		preRegisteredJobId = reg.record.id;
	}
	return {
		ok: true,
		job: { launch, effectiveKind, startInBackground, summary, timeoutMs, callKey, preRegisteredJobId },
	};
}

/** Complete a background job's record when its handle settles. Hosts pass
 * their own status-refresh and stale-marker callbacks. */
export function wireBackgroundCompletion(options: {
	jobManager: JobManager;
	jobId: string;
	handle: RunningBashHandle;
	summary?: string;
	onCompleted?: () => void;
	onError?: (err: unknown, jobId: string) => void;
}): void {
	void options.handle.completion
		.then((done) => {
			options.jobManager.completeJob({
				id: options.jobId,
				outcome: done.outcome,
				exitCode: done.exitCode,
				signal: done.signal,
				stdout: done.stdout,
				stderr: done.stderr,
				summary: options.summary,
				truncated: done.truncated,
				logPath: done.logPath,
				stderrPath: done.stderrPath,
			});
			options.onCompleted?.();
		})
		.catch((err) => {
			options.onError?.(err, options.jobId);
		});
}

export type AttachBackgroundResult =
	| { cancelled: true }
	| { cancelled?: false; jobId: string; text: string; isError?: boolean };

/** Register or update the job record for a backgrounded handle, wire its
 * completion, and produce the model-facing start text. The host supplies its
 * own text for the cancelled case (its shutdown vocabulary differs). */
export async function attachBackgroundJob(options: {
	tool: string;
	jobManager: JobManager;
	job: PreparedJob;
	handle: RunningBashHandle;
	autoPromoted: boolean;
	shuttingDown: boolean;
	autoBgMs: number;
	onCompleted?: () => void;
	onError?: (err: unknown, jobId: string) => void;
}): Promise<AttachBackgroundResult> {
	if (options.shuttingDown) {
		await options.handle.cancel("cancelled").catch(() => {});
		if (options.job.preRegisteredJobId !== undefined) {
			options.jobManager.completeJob({
				id: options.job.preRegisteredJobId,
				outcome: "cancelled",
				summary: options.job.summary,
			});
		}
		return { cancelled: true };
	}
	let jobId: string;
	if (options.job.preRegisteredJobId !== undefined) {
		jobId = options.job.preRegisteredJobId;
		options.jobManager.updateJob(jobId, {
			pid: options.handle.pid,
			logPath: options.handle.logPath,
			stderrPath: options.handle.stderrPath,
			timeoutMs: options.handle.timeoutMs,
			detachable: options.job.effectiveKind === "service",
			handle: buildBashControlHandle(options.handle),
		});
	} else {
		const reg = options.jobManager.registerJob({
			tool: options.tool,
			kind: options.job.effectiveKind,
			command: options.job.launch.command,
			description: options.job.summary,
			timeoutMs: options.handle.timeoutMs,
			pid: options.handle.pid,
			logPath: options.handle.logPath,
			stderrPath: options.handle.stderrPath,
			detachable: false,
			autoPromoted: options.autoPromoted,
			callKey: options.job.callKey,
			handle: buildBashControlHandle(options.handle),
		});
		if (!reg.ok) {
			await options.handle.cancel("cancelled");
			return { cancelled: false, jobId: "", text: reg.message, isError: true };
		}
		jobId = reg.record.id;
	}
	wireBackgroundCompletion({
		jobManager: options.jobManager,
		jobId,
		handle: options.handle,
		summary: options.job.summary,
		onCompleted: options.onCompleted,
		onError: options.onError,
	});
	const text = options.autoPromoted
		? formatAutoPromotedText(jobId, options.job.summary, options.autoBgMs)
		: formatStartedJobText(jobId, options.job.summary, options.job.effectiveKind);
	return { jobId, text };
}
