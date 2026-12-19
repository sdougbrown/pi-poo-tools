import { readBoundedTail } from "./output.ts";
import {
	TAIL_MAX_BYTES,
	TAIL_MAX_LINES,
	type FeedInspectInfo,
	type FeedProvider,
	type FeedSummary,
	type JobKind,
	type JobOutcome,
	type JobRecord,
	type JobResultPayload,
	type PooToolsConfig,
} from "./types.ts";

export type JobAction = "list" | "inspect" | "cancel" | "detach";

const VALID_ACTIONS = new Set<JobAction>(["list", "inspect", "cancel", "detach"]);
const ACTIVE_FEED_STATUSES = new Set(["starting", "running", "restarting", "suspended"]);

export interface PartialOutputSnapshot {
	stdout?: string;
	stderr?: string;
}

export interface DetachHandleResult {
	ok: boolean;
	pid?: number;
	error?: string;
}

export interface JobControlHandle {
	cancel?: (reason?: "cancelled" | "timed_out") => Promise<void> | void;
	detach?: () => DetachHandleResult | Promise<DetachHandleResult>;
	pid?: number;
	timeoutMs?: number;
	getPartialOutput?: () => PartialOutputSnapshot;
}

export interface RegisterJobSpec {
	tool: string;
	kind: JobKind;
	command: string;
	description?: string;
	timeoutMs?: number;
	pid?: number;
	logPath?: string;
	stderrPath?: string;
	detachable?: boolean;
	autoPromoted?: boolean;
	callKey?: string;
	handle?: JobControlHandle;
}

export type RegisterJobResult =
	| { ok: true; record: JobRecord }
	| { ok: false; reason: "max_running" | "duplicate"; message: string; existingJobId?: string };

export interface CompleteJobInput {
	id: string;
	outcome: JobOutcome;
	exitCode?: number | null;
	signal?: NodeJS.Signals | null;
	stdout?: string;
	stderr?: string;
	summary?: string;
	truncated?: boolean;
	logPath?: string;
	stderrPath?: string;
	endedAt?: number;
}

export interface JobActionParams {
	action?: string;
	job?: string;
}

export interface JobActionResult {
	text: string;
	isError?: boolean;
	details?: Record<string, unknown>;
}

export interface DurationWarningInfo {
	id: string;
	elapsedMs: number;
	timeoutMs: number;
}

export interface JobManagerOptions {
	config: PooToolsConfig;
	feedProvider?: FeedProvider;
	onJobCompleted?: (payload: JobResultPayload) => void;
	onDurationWarning?: (info: DurationWarningInfo) => void;
	now?: () => number;
	tailMaxBytes?: number;
	tailMaxLines?: number;
	setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
	clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

type TerminalClaim = "none" | "detached" | "cancelled" | "closed" | "completed";

interface JobEntry {
	record: JobRecord;
	handle?: JobControlHandle;
	claim: TerminalClaim;
	warningTimer?: ReturnType<typeof setTimeout>;
	warningFired: boolean;
}

const END_TURN_WAITS_TEXT = "Ending your turn with no tool calls does not finish the run";
const RUNNING_JOBS_HINT_TEXT = `Do not poll or run no-ops. ${END_TURN_WAITS_TEXT}; it waits for each bounded job's result.`;

function cloneJobRecord(record: JobRecord): JobRecord {
	return { ...record };
}

function summarizeJob(record: JobRecord): string {
	const raw = record.description?.trim() || record.summary?.trim() || record.command.trim();
	const singleLine = raw.replace(/\s+/g, " ");
	if (singleLine.length <= 80) return singleLine;
	return `${singleLine.slice(0, 77)}...`;
}

function formatDuration(ms: number): string {
	const safe = Math.max(0, Math.round(ms));
	if (safe < 1000) return `${safe}ms`;
	if (safe < 60_000) return `${(safe / 1000).toFixed(1)}s`;
	const totalSeconds = Math.floor(safe / 1000);
	const hours = Math.floor(totalSeconds / 3600);
	const minutes = Math.floor((totalSeconds % 3600) / 60);
	const seconds = totalSeconds % 60;
	if (hours > 0) return `${hours}h${String(minutes).padStart(2, "0")}m`;
	return `${minutes}m${String(seconds).padStart(2, "0")}s`;
}

function formatWaitAdvice(runningIds: string[]): string {
	if (runningIds.length === 1) {
		const id = runningIds[0];
		return `${END_TURN_WAITS_TEXT}: continue independent work, or end your turn and ${id}'s result will arrive automatically and start your next turn. To stop a job, use jobs with action "cancel". For a timed check-in before ${id} finishes, subscribe the timer feed with once: true and until_job: "${id}" and end your turn.`;
	}
	return `${END_TURN_WAITS_TEXT}: continue independent work, or end your turn and each job's result will arrive automatically and start your next turn. To stop a job, use jobs with action "cancel". For a timed check-in before a job finishes, subscribe the timer feed with once: true and until_job and end your turn.`;
}

function unrefTimer(handle: ReturnType<typeof setTimeout>): void {
	if (typeof handle === "object" && handle !== null && "unref" in handle) {
		const maybeUnref = (handle as { unref?: unknown }).unref;
		if (typeof maybeUnref === "function") maybeUnref.call(handle);
	}
}

interface ReadTailInfo {
	text: string;
	totalBytes: number;
	stderrTotalBytes: number;
	truncated: boolean;
}

function safeReadTail(
	filePath: string | undefined,
	maxBytes: number,
	maxLines: number,
): { exists: boolean; text: string; totalBytes: number; truncated: boolean } {
	if (!filePath) return { exists: false, text: "", totalBytes: 0, truncated: false };
	try {
		const result = readBoundedTail(filePath, maxBytes, maxLines);
		return { exists: true, text: result.text, totalBytes: result.totalBytes, truncated: result.truncated };
	} catch {
		return { exists: false, text: "", totalBytes: 0, truncated: false };
	}
}

/**
 * Session-owned manager for bounded jobs, session-lived service jobs, and
 * unified feed listing/inspection/cancellation via `FeedProvider`.
 */
export class JobManager {
	private readonly config: PooToolsConfig;
	private feedProvider: FeedProvider | undefined;
	private readonly onJobCompleted: ((payload: JobResultPayload) => void) | undefined;
	private readonly onDurationWarning: ((info: DurationWarningInfo) => void) | undefined;
	private readonly now: () => number;
	private readonly tailMaxBytes: number;
	private readonly tailMaxLines: number;
	private readonly setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
	private readonly clearTimer: (handle: ReturnType<typeof setTimeout>) => void;

	private nextId = 1;
	private readonly jobs = new Map<string, JobEntry>();
	private readonly jobOrder: string[] = [];
	private turnEpoch = 0;
	private lastPollKey: string | null = null;

	constructor(options: JobManagerOptions) {
		this.config = options.config;
		this.feedProvider = options.feedProvider;
		this.onJobCompleted = options.onJobCompleted;
		this.onDurationWarning = options.onDurationWarning;
		this.now = options.now ?? (() => Date.now());
		this.tailMaxBytes = options.tailMaxBytes ?? TAIL_MAX_BYTES;
		this.tailMaxLines = options.tailMaxLines ?? TAIL_MAX_LINES;
		this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
		this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle));
	}

	setFeedProvider(provider: FeedProvider | undefined): void {
		this.feedProvider = provider;
	}

	registerJob(spec: RegisterJobSpec): RegisterJobResult {
		const liveCount = this.runningJobCount();
		if (this.config.maxRunning > 0 && liveCount >= this.config.maxRunning) {
			return {
				ok: false,
				reason: "max_running",
				message: `Too many jobs running (${liveCount}/${this.config.maxRunning}); cancel one or end your turn and wait for a job's result.`,
			};
		}

		if (spec.callKey !== undefined && spec.callKey.length > 0) {
			const duplicateId = this.findDuplicateRunningJob(spec.callKey);
			if (duplicateId !== undefined) {
				return {
					ok: false,
					reason: "duplicate",
					existingJobId: duplicateId,
					message: `The same ${spec.tool} call is already running as job ${duplicateId}; end your turn to wait for its result, or cancel ${duplicateId} first.`,
				};
			}
		}

		const id = `j${this.nextId++}`;
		const startedAt = this.now();
		const timeoutMs = spec.timeoutMs ?? spec.handle?.timeoutMs ?? (spec.kind === "bounded" ? this.config.jobTimeoutMs : undefined);
		const record: JobRecord = {
			id,
			tool: spec.tool,
			kind: spec.kind,
			status: "running",
			command: spec.command,
			description: spec.description,
			startedAt,
			timeoutMs,
			pid: spec.pid ?? spec.handle?.pid,
			logPath: spec.logPath,
			stderrPath: spec.stderrPath,
			detachable: spec.kind === "service" && Boolean(spec.detachable),
			autoPromoted: spec.autoPromoted,
			callKey: spec.callKey,
		};

		const entry: JobEntry = {
			record,
			handle: spec.handle,
			claim: "none",
			warningFired: false,
		};

		if (record.kind === "bounded" && timeoutMs !== undefined && timeoutMs > 0 && this.onDurationWarning) {
			const warnDelay = Math.floor(timeoutMs * 0.9);
			const timer = this.setTimer(() => {
				if (entry.warningFired || entry.record.status !== "running") return;
				entry.warningFired = true;
				entry.warningTimer = undefined;
				this.onDurationWarning?.({
					id: entry.record.id,
					elapsedMs: Math.max(0, this.now() - entry.record.startedAt),
					timeoutMs,
				});
			}, warnDelay);
			unrefTimer(timer);
			entry.warningTimer = timer;
		}

		this.jobs.set(id, entry);
		this.jobOrder.push(id);
		return { ok: true, record: cloneJobRecord(record) };
	}

	/** Update metadata/control handle for a running job (e.g., after auto-promotion attaches a handle). */
	updateJob(
		id: string,
		patch: Partial<Pick<JobRecord, "pid" | "logPath" | "stderrPath" | "timeoutMs" | "detachable" | "summary">> & {
			handle?: JobControlHandle;
		},
	): JobRecord | undefined {
		const entry = this.jobs.get(id);
		if (!entry || entry.record.status !== "running") return undefined;
		if (patch.pid !== undefined) entry.record.pid = patch.pid;
		if (patch.logPath !== undefined) entry.record.logPath = patch.logPath;
		if (patch.stderrPath !== undefined) entry.record.stderrPath = patch.stderrPath;
		if (patch.timeoutMs !== undefined) entry.record.timeoutMs = patch.timeoutMs;
		if (patch.detachable !== undefined) entry.record.detachable = entry.record.kind === "service" && patch.detachable;
		if (patch.summary !== undefined) entry.record.summary = patch.summary;
		if (patch.handle !== undefined) entry.handle = patch.handle;
		return cloneJobRecord(entry.record);
	}

	/**
	 * Record terminal completion for a job, release `until_job` feeds, and emit
	 * `onJobCompleted`. Ignored if the job was already ended or detached.
	 */
	completeJob(input: CompleteJobInput): JobResultPayload | undefined {
		const entry = this.jobs.get(input.id);
		if (!entry) return undefined;
		if (entry.record.status !== "running" || entry.claim === "detached") {
			return undefined;
		}

		entry.claim = entry.claim === "none" ? "completed" : entry.claim;
		this.clearWarningTimer(entry);

		const endedAt = input.endedAt ?? this.now();
		entry.record.status = "ended";
		entry.record.endedAt = endedAt;
		entry.record.outcome = input.outcome;
		if (input.exitCode !== undefined) entry.record.exitCode = input.exitCode;
		if (input.signal !== undefined) entry.record.signal = input.signal;
		if (input.logPath !== undefined) entry.record.logPath = input.logPath;
		if (input.stderrPath !== undefined) entry.record.stderrPath = input.stderrPath;
		if (input.summary !== undefined) entry.record.summary = input.summary;

		this.feedProvider?.onJobEnded(input.id);

		const payload: JobResultPayload = {
			id: entry.record.id,
			tool: entry.record.tool,
			kind: entry.record.kind,
			outcome: input.outcome,
			exitCode: input.exitCode,
			signal: input.signal,
			elapsedMs: Math.max(0, endedAt - entry.record.startedAt),
			stdout: input.stdout ?? "",
			stderr: input.stderr ?? "",
			logPath: entry.record.logPath,
			stderrPath: entry.record.stderrPath,
			summary: entry.record.summary ?? summarizeJob(entry.record),
			truncated: input.truncated,
		};
		this.onJobCompleted?.(payload);
		return payload;
	}

	getJob(id: string): JobRecord | undefined {
		const entry = this.jobs.get(id);
		return entry ? cloneJobRecord(entry.record) : undefined;
	}

	listJobs(): JobRecord[] {
		const out: JobRecord[] = [];
		for (const id of this.jobOrder) {
			const entry = this.jobs.get(id);
			if (entry) out.push(cloneJobRecord(entry.record));
		}
		return out;
	}

	runningJobCount(): number {
		let count = 0;
		for (const entry of this.jobs.values()) {
			if (entry.record.status === "running") count++;
		}
		return count;
	}

	/** Count running bounded jobs only; service jobs never keep a run open. */
	runningBlockingCount(): number {
		let count = 0;
		for (const entry of this.jobs.values()) {
			if (entry.record.status === "running" && entry.record.kind === "bounded") {
				count++;
			}
		}
		return count;
	}

	runningBlockingIds(): string[] {
		const out: string[] = [];
		for (const id of this.jobOrder) {
			const entry = this.jobs.get(id);
			if (entry && entry.record.status === "running" && entry.record.kind === "bounded") {
				out.push(id);
			}
		}
		return out;
	}

	runningCounts(): { bounded: number; service: number; feeds: number } {
		let bounded = 0;
		let service = 0;
		for (const entry of this.jobs.values()) {
			if (entry.record.status !== "running") continue;
			if (entry.record.kind === "service") service++;
			else bounded++;
		}
		const feeds = (this.feedProvider?.list() ?? []).filter((feed) => ACTIVE_FEED_STATUSES.has(feed.status)).length;
		return { bounded, service, feeds };
	}

	/** Reset consecutive repeat-poll guard when another tool executes. */
	noteOtherToolCall(): void {
		this.lastPollKey = null;
	}

	/** Reset consecutive repeat-poll guard and advance epoch at a turn boundary. */
	noteTurnBoundary(): void {
		this.turnEpoch++;
		this.lastPollKey = null;
	}

	async executeAction(params: JobActionParams = {}): Promise<JobActionResult> {
		const rawAction = params.action === undefined || params.action === "" ? "list" : params.action;
		if (!VALID_ACTIONS.has(rawAction as JobAction)) {
			return {
				isError: true,
				text: `jobs: unknown action ${JSON.stringify(rawAction)}; expected one of list, inspect, cancel, detach.`,
			};
		}
		const action = rawAction as JobAction;
		const jobId = params.job?.trim();

		if (action === "list") {
			if (jobId) {
				return {
					isError: true,
					text: `jobs: action "list" does not accept a job identifier.`,
				};
			}
			return this.actionList();
		}

		if (!jobId) {
			return {
				isError: true,
				text: `jobs: action "${action}" requires a non-empty job identifier.`,
			};
		}

		switch (action) {
			case "inspect":
				return this.actionInspect(jobId);
			case "cancel":
				return this.actionCancel(jobId);
			case "detach":
				return this.actionDetach(jobId);
		}
	}

	async shutdown(options?: { keepRunning?: boolean }): Promise<void> {
		const keepRunning = Boolean(options?.keepRunning);
		const cancels: Array<Promise<void>> = [];

		for (const entry of this.jobs.values()) {
			this.clearWarningTimer(entry);
			if (keepRunning) continue;
			if (entry.record.status !== "running" || entry.claim !== "none") continue;
			entry.claim = "closed";
			const cancelFn = entry.handle?.cancel;
			if (!cancelFn) continue;
			cancels.push(
				Promise.resolve()
					.then(() => cancelFn("cancelled"))
					.catch(() => undefined),
			);
		}

		if (cancels.length > 0) {
			await Promise.allSettled(cancels);
		}
	}

	private findDuplicateRunningJob(callKey: string): string | undefined {
		for (const id of this.jobOrder) {
			const entry = this.jobs.get(id);
			if (entry && entry.record.status === "running" && entry.record.callKey === callKey) {
				return id;
			}
		}
		return undefined;
	}

	private clearWarningTimer(entry: JobEntry): void {
		if (entry.warningTimer !== undefined) {
			this.clearTimer(entry.warningTimer);
			entry.warningTimer = undefined;
		}
	}

	private actionList(): JobActionResult {
		const blockingIds = this.runningBlockingIds();
		if (blockingIds.length === 0) {
			this.lastPollKey = null;
		} else {
			const key = `list:${this.turnEpoch}:${blockingIds.join(",")}`;
			if (this.lastPollKey === key) {
				const subject =
					blockingIds.length === 1
						? `background job ${blockingIds[0]} is`
						: `background jobs ${blockingIds.join(", ")} are`;
				return {
					isError: true,
					text: `jobs: refused repeated poll while ${subject} still running; nothing has changed since your last jobs call. ${formatWaitAdvice(blockingIds)}`,
					details: { action: "list", refused: "repeated_poll", runningIds: blockingIds },
				};
			}
			this.lastPollKey = key;
		}

		const now = this.now();
		const jobRecords = this.listJobs();
		const feeds: FeedSummary[] = this.feedProvider?.list() ?? [];
		if (jobRecords.length === 0 && feeds.length === 0) {
			return {
				text: "There are no background jobs or feeds.",
				details: { action: "list", jobs: [], feeds: [] },
			};
		}

		const lines: string[] = [];
		for (const job of jobRecords) {
			const elapsed = (job.endedAt ?? now) - job.startedAt;
			const statusLabel = job.status === "ended" && job.outcome ? `ended (${job.outcome})` : job.status;
			lines.push(`${job.id} · ${job.tool} · ${job.kind} · ${statusLabel} · ${summarizeJob(job)} · ${formatDuration(elapsed)}`);
		}
		for (const feed of feeds) {
			const elapsed = feed.elapsedMs ?? (feed.startedAt !== undefined ? Math.max(0, now - feed.startedAt) : undefined);
			const parts = [feed.id, `feed(${feed.name})`, feed.scopeKind, feed.status];
			if (feed.once) parts.push("once");
			if (feed.untilJob) parts.push(`until_job=${feed.untilJob}`);
			if (feed.summary) parts.push(feed.summary);
			if (elapsed !== undefined) parts.push(formatDuration(elapsed));
			lines.push(parts.join(" · "));
		}
		if (blockingIds.length > 0) {
			lines.push(RUNNING_JOBS_HINT_TEXT);
		}
		return {
			text: lines.join("\n"),
			details: { action: "list", jobs: jobRecords, feeds },
		};
	}

	private actionInspect(id: string): JobActionResult {
		const entry = this.jobs.get(id);
		if (!entry) {
			const feed = this.feedProvider?.inspect(id);
			if (feed) {
				this.lastPollKey = null;
				return this.formatFeedInspect(feed);
			}
			this.lastPollKey = null;
			return {
				isError: true,
				text: `jobs: unknown job or feed "${id}".`,
			};
		}

		const { record } = entry;
		const isLiveBounded = record.kind === "bounded" && record.status === "running";
		const tailInfo = this.readJobTail(entry);

		if (!isLiveBounded) {
			this.lastPollKey = null;
		} else {
			// Ignore elapsed time so a silent bounded job trips the repeat-poll guard.
			const key = `inspect:${this.turnEpoch}:${record.id}:${record.status}:${tailInfo.totalBytes}:${tailInfo.stderrTotalBytes}:${tailInfo.text}`;
			if (this.lastPollKey === key) {
				return {
					isError: true,
					text: `jobs: ${record.id} is unchanged since your last inspect; end your turn to wait for its result instead of polling. ${formatWaitAdvice([record.id])}`,
					details: { action: "inspect", id: record.id, refused: "repeated_poll" },
				};
			}
			this.lastPollKey = key;
		}

		const elapsedMs = Math.max(0, (record.endedAt ?? this.now()) - record.startedAt);
		const statusLabel = record.status === "ended" && record.outcome ? `ended (${record.outcome})` : record.status;
		const timeoutLabel = record.kind === "service" ? "session-lived" : record.timeoutMs ? formatDuration(record.timeoutMs) : "none";

		const lines = [
			`job: ${record.id}`,
			`tool: ${record.tool}`,
			`kind: ${record.kind}`,
			`status: ${statusLabel}`,
			`elapsed: ${formatDuration(elapsedMs)}`,
			`timeout: ${timeoutLabel}`,
		];
		if (record.kind === "service") {
			lines.push(`detachable: ${String(record.detachable && record.status === "running")}`);
		}
		if (record.pid !== undefined) {
			lines.push(`pid: ${record.pid}`);
		}
		if (record.exitCode !== undefined && record.exitCode !== null) {
			lines.push(`exit_code: ${record.exitCode}`);
		}
		if (record.signal) {
			lines.push(`signal: ${record.signal}`);
		}
		if (record.logPath) {
			lines.push(`log: ${record.logPath}`);
		}
		if (record.stderrPath) {
			lines.push(`stderr_log: ${record.stderrPath}`);
		}
		lines.push(`summary: ${summarizeJob(record)}`);
		lines.push("Output:");
		lines.push(tailInfo.text);

		return {
			text: lines.join("\n"),
			details: {
				action: "inspect",
				job: cloneJobRecord(record),
				elapsedMs,
				totalBytes: tailInfo.totalBytes,
				stderrTotalBytes: tailInfo.stderrTotalBytes,
				truncated: tailInfo.truncated,
				tail: tailInfo.text,
			},
		};
	}

	private readJobTail(entry: JobEntry): ReadTailInfo {
		const { record } = entry;
		const out = safeReadTail(record.logPath, this.tailMaxBytes, this.tailMaxLines);
		const err = safeReadTail(record.stderrPath, this.tailMaxBytes, this.tailMaxLines);

		if (out.exists || err.exists) {
			const parts: string[] = [];
			if (out.text.length > 0) parts.push(out.text);
			if (err.text.length > 0) parts.push(`[stderr]\n${err.text}`);
			return {
				text: parts.length > 0 ? parts.join("\n") : "(no output yet)",
				totalBytes: out.totalBytes,
				stderrTotalBytes: err.totalBytes,
				truncated: out.truncated || err.truncated,
			};
		}

		const partial = entry.handle?.getPartialOutput?.();
		if (partial && (partial.stdout || partial.stderr)) {
			const parts: string[] = [];
			if (partial.stdout) parts.push(partial.stdout);
			if (partial.stderr) parts.push(`[stderr]\n${partial.stderr}`);
			const combined = parts.join("\n");
			return {
				text: combined,
				totalBytes: Buffer.byteLength(partial.stdout ?? "", "utf8"),
				stderrTotalBytes: Buffer.byteLength(partial.stderr ?? "", "utf8"),
				truncated: false,
			};
		}

		return {
			text: "(no output yet)",
			totalBytes: 0,
			stderrTotalBytes: 0,
			truncated: false,
		};
	}

	private formatFeedInspect(feed: FeedInspectInfo): JobActionResult {
		const lines = [
			`feed: ${feed.id}`,
			`name: ${feed.name}`,
			`scope: ${feed.scopeKind}`,
			`status: ${feed.status}`,
		];
		const elapsed = feed.elapsedMs ?? (feed.startedAt !== undefined ? Math.max(0, this.now() - feed.startedAt) : undefined);
		if (elapsed !== undefined) lines.push(`elapsed: ${formatDuration(elapsed)}`);
		if (feed.once) lines.push("once: true");
		if (feed.untilJob) lines.push(`until_job: ${feed.untilJob}`);
		if (feed.deliveries !== undefined) {
			const cap = feed.maxDeliveries !== undefined ? `/${feed.maxDeliveries}` : "";
			lines.push(`deliveries: ${feed.deliveries}${cap}`);
		}
		if (feed.wakes !== undefined) {
			const cap = feed.maxWakes !== undefined && feed.maxWakes > 0 ? `/${feed.maxWakes}` : "";
			lines.push(`wakes: ${feed.wakes}${cap}`);
		}
		if (feed.pending !== undefined) lines.push(`pending: ${feed.pending}`);
		if (feed.lastError) lines.push(`last error: ${feed.lastError}`);
		if (feed.detail) lines.push(`detail: ${feed.detail}`);
		return {
			text: lines.join("\n"),
			details: { action: "inspect", feed },
		};
	}

	private async actionCancel(id: string): Promise<JobActionResult> {
		this.lastPollKey = null;
		const entry = this.jobs.get(id);
		if (!entry) {
			if (this.feedProvider) {
				const result = await this.feedProvider.cancel(id);
				return {
					...(result.ok ? {} : { isError: true }),
					text: result.message,
					details: { action: "cancel", id, feed: true, ok: result.ok },
				};
			}
			return {
				isError: true,
				text: `jobs: unknown job or feed "${id}".`,
			};
		}

		if (entry.record.status === "detached" || entry.claim === "detached") {
			return {
				isError: true,
				text: `jobs: ${id} is already detached; stop it with kill ${entry.record.pid ?? "<pid>"}.`,
			};
		}
		if (entry.record.status === "ended" || entry.claim === "completed") {
			return {
				isError: true,
				text: `jobs: ${id} has already ended (${entry.record.outcome ?? "ended"}).`,
			};
		}
		if (entry.claim === "cancelled") {
			return {
				isError: true,
				text: `jobs: ${id} is already being cancelled.`,
			};
		}
		if (entry.claim === "closed") {
			return {
				isError: true,
				text: `jobs: ${id} is already shutting down.`,
			};
		}

		entry.claim = "cancelled";
		this.clearWarningTimer(entry);
		try {
			await entry.handle?.cancel?.("cancelled");
		} catch (err) {
			const detail = err instanceof Error ? err.message : String(err);
			return {
				isError: true,
				text: `jobs: failed to cancel ${id}: ${detail}`,
			};
		}
		return {
			text: `The job ${id} was cancelled.`,
			details: { action: "cancel", id, ok: true },
		};
	}

	private async actionDetach(id: string): Promise<JobActionResult> {
		this.lastPollKey = null;
		const entry = this.jobs.get(id);
		if (!entry) {
			if (this.feedProvider?.inspect(id)) {
				return {
					isError: true,
					text: `jobs: feed "${id}" cannot be detached; use action "cancel" to stop it.`,
				};
			}
			return {
				isError: true,
				text: `jobs: unknown job "${id}".`,
			};
		}

		if (entry.record.kind !== "service") {
			return {
				isError: true,
				text: `jobs: ${id} is a bounded job and cannot be detached.`,
			};
		}
		if (entry.record.status === "detached" || entry.claim === "detached") {
			return {
				isError: true,
				text: `jobs: ${id} is already detached (pid ${entry.record.pid ?? "unknown"}).`,
			};
		}
		if (entry.record.status !== "running" || entry.claim !== "none") {
			return {
				isError: true,
				text: `jobs: ${id} cannot be detached (state: ${entry.claim !== "none" ? entry.claim : entry.record.status}).`,
			};
		}
		if (!entry.record.detachable || !entry.handle?.detach) {
			return {
				isError: true,
				text: `jobs: ${id} is not detachable in this environment.`,
			};
		}

		// Atomic single-claim: block concurrent detach/cancel/shutdown/completion while detaching.
		entry.claim = "detached";
		let result: DetachHandleResult;
		try {
			result = await entry.handle.detach();
		} catch (err) {
			entry.claim = "none";
			const detail = err instanceof Error ? err.message : String(err);
			return {
				isError: true,
				text: `jobs: failed to detach ${id}: ${detail}`,
			};
		}

		if (!result.ok) {
			entry.claim = "none";
			return {
				isError: true,
				text: `jobs: failed to detach ${id}: ${result.error ?? "service could not be detached"}`,
			};
		}

		this.clearWarningTimer(entry);
		const pid = result.pid ?? entry.record.pid;
		entry.record.status = "detached";
		entry.record.detachable = false;
		if (pid !== undefined) entry.record.pid = pid;
		entry.record.endedAt = this.now();
		this.feedProvider?.onJobEnded(id);

		const pidLabel = pid !== undefined ? `PID ${pid}` : "unknown PID";
		const logNote = entry.record.logPath ? ` (log: ${entry.record.logPath})` : "";
		return {
			text: `Service ${id} detached as ${pidLabel}${logNote}. It now survives session close; stop it with kill ${pid ?? "<pid>"}.`,
			details: { action: "detach", id, pid, logPath: entry.record.logPath, ok: true },
		};
	}
}
