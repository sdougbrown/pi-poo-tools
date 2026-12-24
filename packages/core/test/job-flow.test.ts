import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { checkSleepGuard, prepareJobInvocation } from "../src/job-flow.ts";
import { validateFeedsParams } from "../src/feeds-bridge.ts";
import { FeedsBridge } from "../src/feeds-bridge.ts";
import { JobManager } from "../src/job-manager.ts";
import { loadConfig } from "../src/types.ts";

const config = loadConfig({ POO_TOOLS_SLEEP_THRESHOLD_S: "30" });

function makeJobManager(): JobManager {
	return new JobManager({
		config,
		feedProvider: new FeedsBridge({ onFeedItem: () => {}, now: () => Date.now() }),
	});
}

describe("validateFeedsParams (shared by both adapters)", () => {
	it("rejects id and subscribe params on list", () => {
		assert.match(validateFeedsParams({ action: "list", id: "feed:x" })!, /"list" does not accept "id"/);
		assert.match(
			validateFeedsParams({ action: "list", feed: "timer" })!,
			/"list" does not accept subscribe parameters/,
		);
		assert.equal(validateFeedsParams({ action: "list" }), undefined);
	});

	it("rejects subscribe params on inspect and cancel", () => {
		assert.match(validateFeedsParams({ action: "inspect", id: "feed:timer", once: true })!, /"inspect" only accepts "id"/);
		assert.match(validateFeedsParams({ action: "cancel", id: "feed:timer", command: "x" })!, /"cancel" only accepts "id"/);
	});

	it("rejects id on subscribe and cross-field misuse", () => {
		assert.match(validateFeedsParams({ action: "subscribe", id: "feed:x", feed: "timer" })!, /does not accept "id"/);
		assert.match(validateFeedsParams({ action: "subscribe", feed: "timer", input: "x" })!, /"input" is only valid/);
		assert.match(validateFeedsParams({ action: "subscribe", command: "x", args: ["a"] })!, /"args" is only valid/);
		assert.match(validateFeedsParams({ action: "subscribe", scope: {}, command: "x" })!, /"scope" is only valid/);
	});

	it("requires exactly one of feed, command, saved", () => {
		assert.match(validateFeedsParams({ action: "subscribe" })!, /Provide exactly one/);
		assert.match(validateFeedsParams({ action: "subscribe", feed: "timer", command: "x" })!, /Provide exactly one/);
	});

	it("accepts valid calls for each action", () => {
		assert.equal(validateFeedsParams({ action: "inspect", id: "feed:timer" }), undefined);
		assert.equal(validateFeedsParams({ action: "subscribe", feed: "timer", scope: { schedule: "@hourly" } }), undefined);
		assert.equal(validateFeedsParams({ action: "subscribe", command: "x", input: "y" }), undefined);
		assert.equal(validateFeedsParams({ action: "subscribe", saved: "greet", args: ["a"], input: "y" }), undefined);
	});
});

describe("checkSleepGuard", () => {
	it("passes through when nothing blocking runs", () => {
		assert.equal(checkSleepGuard("sleep 5", makeJobManager(), config), undefined);
	});

	it("blocks a long sleep while a blocking job is running", () => {
		const jobManager = makeJobManager();
		jobManager.registerJob({ tool: "job", kind: "bounded", command: "node server.js" });
		assert.equal(jobManager.runningBlockingCount(), 1);
		const reason = checkSleepGuard("sleep 45", jobManager, config);
		assert.match(reason!, /sleep/);
	});
});

describe("prepareJobInvocation", () => {
	it("computes callKey from the tool label and clamps seconds to ms", () => {
		const jobManager = makeJobManager();
		const prepared = prepareJobInvocation({
			commandToRun: "node build.js",
			guardSource: "node build.js",
			callIdentity: "cmd:node build.js",
			timeoutSeconds: 0.5,
			tool: "job",
			config,
			jobManager,
		});
		assert.equal(prepared.ok, true);
		if (!prepared.ok) return;
		assert.equal(prepared.job.timeoutMs, 500);
		assert.match(prepared.job.callKey, /^job:bounded:/);
		assert.equal(prepared.job.preRegisteredJobId, undefined); // foreground: nothing pre-registered
	});

	it("pre-registers background jobs and reports duplicate callKeys", () => {
		const jobManager = makeJobManager();
		const first = prepareJobInvocation({
			commandToRun: "node server.js",
			guardSource: "node server.js",
			callIdentity: "cmd:node server.js",
			background: true,
			tool: "job",
			config,
			jobManager,
		});
		assert.equal(first.ok, true);
		if (!first.ok) return;
		assert.match(first.job.preRegisteredJobId!, /^j\d+$/);

		const second = prepareJobInvocation({
			commandToRun: "node server.js",
			guardSource: "node server.js",
			callIdentity: "cmd:node server.js",
			background: true,
			tool: "job",
			config,
			jobManager,
		});
		assert.equal(second.ok, false);
		if (second.ok) return;
		assert.match(second.text, /j\d+/);
	});

	it("blocks the sleep guard inside prepare", () => {
		const jobManager = makeJobManager();
		jobManager.registerJob({ tool: "job", kind: "bounded", command: "node server.js" });
		const prepared = prepareJobInvocation({
			commandToRun: "sleep 45",
			guardSource: "sleep 45",
			callIdentity: "cmd:sleep 5",
			background: true,
			tool: "job",
			config,
			jobManager,
		});
		assert.equal(prepared.ok, false);
	});
});
