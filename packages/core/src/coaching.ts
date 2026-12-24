import { formatDuration } from "./output.ts";
import type { JobKind } from "./types.ts";

export const BASH_PROMPT_GUIDELINES: string[] = [
	"Run slow commands asynchronously with background: true or a trailing & shorthand.",
	"Launch long-lived servers/daemons as session services via nohup CMD ... & or setsid CMD ... & (file-backed stdio, does not keep the run open).",
	"Foreground bash auto-promotes to a background job after the configured threshold (default 120s); background jobs default to a 30m wall-clock timeout (max 4h via timeout).",
	"Avoid tail | grep (it buffers and hangs); use timeout N grep -m1 -E 'PATTERN' <(tail -F -n +1 file).",
	"Never use sleep, polling loops, watch commands, or no-ops (true, :, literal echo/printf) to wait for running jobs.",
	"Reference reusable session bash scripts via saved instead of repeating inline commands.",
];

export const JOBS_PROMPT_GUIDELINES: string[] = [
	"Manage background jobs, services, and feeds with jobs (action: list | inspect | cancel | detach).",
	"To wait, end your turn — there is no wait_job; results arrive as messages and start your next turn.",
	"Do not poll bounded jobs with repeated list or inspect calls.",
	"Service jobs do not keep the run open; inspect them to check readiness, and detach promotes a service to an OS PID that survives session close.",
];

export const FEEDS_PROMPT_GUIDELINES: string[] = [
	"Use feeds (action: list | inspect | subscribe | cancel) for event-driven watches, configured agent-feeds sources, or ad-hoc JSON-lines bash feeds (one JSON object with text per stdout line). Call feeds(action=\"list\") to discover available optional feeds and scope fields.",
	'For a check-in while a job runs, call feeds(action="subscribe", feed="timer", scope={"schedule":"10m"}, once=true, until_job="j3"). If j3 ends first, the timer stops automatically; do not cancel it.',
	'Use feeds(action="inspect", id="...") to check feed status and errors, and feeds(action="cancel", id="...") to stop an active subscription.',
	"There is no feeds_check tool — held feeds coalesce automatically on the next wake or user turn.",
];

export const SCRIPTS_PROMPT_GUIDELINES: string[] = [
	"Use scripts to save, list, inspect, or remove named versioned bash scripts for this session.",
	'Pass saved to bash or feeds(action="subscribe", ...) to run a saved script; each launch pins the resolved revision.',
];

function formatIds(ids: readonly string[]): string {
	return ids.join(", ");
}

/** Collapse whitespace and cap at 80 characters (77 + "...") — the single
 * summary rule behind job start confirmations and job-listing lines, so the
 * two texts can never truncate differently. */
export function summarizeText(raw: string): string {
	const oneLine = raw.replace(/\s+/g, " ");
	return oneLine.length > 80 ? `${oneLine.slice(0, 77)}...` : oneLine;
}

/** One-line command summary shown in job listings and start confirmations. */
export function summarizeCommand(command: string, description?: string): string {
	return summarizeText(description?.trim() || command.trim());
}

export function formatStartedJobText(id: string, summary: string, kind: JobKind): string {
	if (kind === "service") {
		return `[started service ${id} · ${summary}; it runs for this session and does not keep the run open. Use jobs(action="inspect", job="${id}") to check readiness, jobs(action="detach", job="${id}") to keep it after session close, or jobs(action="cancel", job="${id}") to stop it]`;
	}
	return `[started job ${id} · ${summary}; it keeps running after this turn ends. Ending your turn with no tool calls does not finish the run: its result arrives as a message and starts your next turn. If nothing else is left to do, end your turn now instead of sleeping, polling, or running no-ops]`;
}

export function formatAutoPromotedText(id: string, summary: string, afterMs: number): string {
	return `[auto-promoted to job ${id} · ${summary} after ${formatDuration(afterMs)}; it keeps running after this turn ends. Ending your turn with no tool calls does not finish the run: its result arrives as a message and starts your next turn. If nothing else is left to do, end your turn now instead of sleeping, polling, or running no-ops]`;
}

export function formatDuplicateJobText(existingId: string, summary: string): string {
	return `[duplicate call refused: ${existingId} · ${summary} is already running with the same arguments. End your turn to wait for its result, or call jobs(action="cancel", job="${existingId}") to stop it]`;
}

export function formatRunningJobsHint(runningIds: string[]): string {
	if (runningIds.length === 0) return "";
	const list = formatIds(runningIds);
	const first = runningIds[0] ?? "j1";
	return `Running jobs (${list}) keep going after this turn ends; end your turn to wait instead of sleeping or polling. Need a check-in? Call feeds(action="subscribe", feed="timer", scope={"schedule":"10m"}, once=true, until_job="${first}").`;
}

export function formatSleepBlockedReason(kind: "sleep" | "noop", detail: string, runningIds: string[]): string {
	const label = kind === "sleep" ? "sleep" : "no-op";
	const running = runningIds.length > 0 ? ` while jobs (${formatIds(runningIds)}) are running` : "";
	const targetJob = runningIds[0] ?? "j1";
	return `Refused ${label} (${detail})${running}. Ending your turn waits without blocking — results arrive as a message and start your next turn. If you want a timed check-in, call feeds(action="subscribe", feed="timer", scope={"schedule":"10m"}, once=true, until_job="${targetJob}").`;
}

export function formatRepeatPollBlockedReason(action: "list" | "inspect", jobId?: string): string {
	if (action === "inspect") {
		const target = jobId !== undefined && jobId.length > 0 ? ` for ${jobId}` : "";
		const untilJob = jobId !== undefined && jobId.length > 0 ? jobId : "j1";
		return `Refused repeated jobs(action="inspect")${target} with unchanged output. Bounded job results arrive automatically when the job finishes — end your turn to wait, or call feeds(action="subscribe", feed="timer", scope={"schedule":"10m"}, once=true, until_job="${untilJob}") for a check-in.`;
	}
	return `Refused repeated jobs(action="list") with unchanged running jobs. End your turn to wait — job results arrive automatically as messages and start your next turn.`;
}

export function formatDurationBudgetWarning(id: string, elapsedMs: number, timeoutMs: number): string {
	const pct = timeoutMs > 0 ? Math.round((elapsedMs / timeoutMs) * 100) : 100;
	return `[duration warning: job ${id} has used ${formatDuration(elapsedMs)} / ${formatDuration(timeoutMs)} (${pct}% of its timeout budget). Inspect progress, wrap up, or cancel if stuck]`;
}
