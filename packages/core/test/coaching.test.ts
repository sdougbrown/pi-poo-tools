import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	BASH_PROMPT_GUIDELINES,
	FEEDS_PROMPT_GUIDELINES,
	JOBS_PROMPT_GUIDELINES,
	SCRIPTS_PROMPT_GUIDELINES,
	formatAutoPromotedText,
	formatDuplicateJobText,
	formatDurationBudgetWarning,
	formatRepeatPollBlockedReason,
	formatRunningJobsHint,
	formatSleepBlockedReason,
	formatStartedJobText,
} from "../src/coaching.ts";

describe("prompt guidelines", () => {
	it("contains lean, non-empty directives covering core async patterns", () => {
		for (const group of [
			BASH_PROMPT_GUIDELINES,
			JOBS_PROMPT_GUIDELINES,
			FEEDS_PROMPT_GUIDELINES,
			SCRIPTS_PROMPT_GUIDELINES,
		]) {
			assert.ok(group.length > 0);
			for (const line of group) {
				assert.ok(line.trim().length > 10);
			}
		}

		const bash = BASH_PROMPT_GUIDELINES.join("\n");
		assert.match(bash, /background: true/);
		assert.match(bash, /nohup/);
		assert.match(bash, /grep -m1/);
		assert.match(bash, /tail -F/);
		assert.match(bash, /sleep/);

		const jobs = JOBS_PROMPT_GUIDELINES.join("\n");
		assert.match(jobs, /no wait_job/);
		assert.match(jobs, /detach/);
		assert.match(jobs, /inspect/);

		const feeds = FEEDS_PROMPT_GUIDELINES.join("\n");
		assert.match(feeds, /feeds\(action="subscribe", feed="timer"/);
		assert.match(feeds, /"once":true|once=true/);
		assert.match(feeds, /"until_job":"j3"|until_job="j3"/);
		assert.match(feeds, /feeds\(action="inspect"/);
		assert.match(feeds, /feeds\(action="cancel"/);
		assert.match(feeds, /no feeds_check/i);

		const scripts = SCRIPTS_PROMPT_GUIDELINES.join("\n");
		assert.match(scripts, /saved/);
		assert.match(scripts, /revision/);
	});
});

describe("coaching formatters", () => {
	it("formats bounded and service job start notices", () => {
		const bounded = formatStartedJobText("j3", "npm test", "bounded");
		assert.match(bounded, /started job j3 · npm test/);
		assert.match(bounded, /end your turn now/i);

		const service = formatStartedJobText("j4", "vite dev", "service");
		assert.match(service, /started service j4 · vite dev/);
		assert.match(service, /does not keep the run open/);
		assert.match(service, /action="inspect", job="j4"/);
		assert.match(service, /action="detach", job="j4"/);
		assert.match(service, /action="cancel", job="j4"/);
	});

	it("formats auto-promotion and duplicate job notices", () => {
		const promoted = formatAutoPromotedText("j2", "cargo build", 120_000);
		assert.match(promoted, /auto-promoted to job j2 · cargo build after 2m/);
		assert.match(promoted, /end your turn now/i);

		const dup = formatDuplicateJobText("j2", "cargo build");
		assert.match(dup, /duplicate call refused: j2 · cargo build/);
		assert.match(dup, /action="cancel", job="j2"/);
	});

	it("formats running jobs hint and returns empty string when none run", () => {
		assert.equal(formatRunningJobsHint([]), "");
		const hint = formatRunningJobsHint(["j2", "j5"]);
		assert.match(hint, /j2, j5/);
		assert.match(hint, /feeds\(action="subscribe"/);
		assert.match(hint, /until_job="j2"/);
	});

	it("formats sleep and no-op blocked reasons", () => {
		const sleep = formatSleepBlockedReason("sleep", "sleep 60", ["j1"]);
		assert.match(sleep, /Refused sleep \(sleep 60\)/);
		assert.match(sleep, /j1/);
		assert.match(sleep, /feeds\(action="subscribe", feed="timer"/);

		const noop = formatSleepBlockedReason("noop", "true", ["j3", "j4"]);
		assert.match(noop, /Refused no-op \(true\)/);
		assert.match(noop, /j3, j4/);
	});

	it("formats repeat poll blocked reasons for list and inspect", () => {
		const listReason = formatRepeatPollBlockedReason("list");
		assert.match(listReason, /jobs\(action="list"\)/);
		assert.match(listReason, /End your turn/);

		const inspectReason = formatRepeatPollBlockedReason("inspect", "j9");
		assert.match(inspectReason, /jobs\(action="inspect"\) for j9/);
		assert.match(inspectReason, /until_job="j9"/);
	});

	it("formats duration budget warning with percentage and formatted durations", () => {
		const warning = formatDurationBudgetWarning("j6", 1_620_000, 1_800_000);
		assert.match(warning, /job j6/);
		assert.match(warning, /27m \/ 30m/);
		assert.match(warning, /90%/);
	});
});
