import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { checkSleepGuard, prepareJobInvocation } from "../src/job-flow.ts";
import { summarizeCommand, summarizeText } from "../src/coaching.ts";
import { validateFeedsParams, formatFeedsListText, formatSubscribedText, formatUnknownFeedsActionText } from "../src/feeds-bridge.ts";
import { ScriptStore, runScriptsAction } from "../src/scripts-store.ts";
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

describe("summarizeCommand / summarizeText", () => {
	it("a short description wins over the command", () => {
		assert.equal(summarizeCommand("npx --yes create-react-app my-app", "scaffold the app"), "scaffold the app");
	});

	it("multi-line whitespace collapses to single spaces", () => {
		assert.equal(summarizeText("build\n  the\tapp   here"), "build the app here");
	});

	it("a string over 80 chars truncates to 80 chars ending in \"...\"", () => {
		const long = "a".repeat(100);
		const summary = summarizeText(long);
		assert.equal(summary.length, 80);
		assert.ok(summary.endsWith("..."));
		assert.equal(summary.slice(0, 77), "a".repeat(77));
	});

	it("the 80-char boundary itself is not truncated", () => {
		const exactly = "b".repeat(80);
		assert.equal(summarizeText(exactly), exactly);
		assert.equal(summarizeCommand("c".repeat(81)).length, 80);
	});
});

describe("shared feeds texts (both adapters)", () => {
	it("formatFeedsListText renders both sections with scope and description", () => {
		const text = formatFeedsListText({
			activeFeeds: [],
			available: [
				{ name: "slack", optional: true, description: "team queue", scopeFields: ["channel"] },
				{ name: "timer", optional: true },
			],
			nowMs: 5_000,
		});
		assert.match(text, /Active\/recent feeds:\n\(none\)/);
		assert.match(text, /Available feeds to subscribe:\nslack \(scope: channel\) — team queue\ntimer/);
	});

	it("formatSubscribedText appends the once/until_job extras in order", () => {
		assert.equal(formatSubscribedText({ scopeKind: "configured", id: "feed:timer" }), "Subscribed configured feed feed:timer.");
		assert.equal(
			formatSubscribedText({ scopeKind: "adhoc", id: "feed:x" }, { once: true, untilJob: "j3" }),
			"Subscribed adhoc feed feed:x (once: stops after first delivery; until_job: auto-stops when j3 ends).",
		);
		assert.match(formatUnknownFeedsActionText("grep"), /unknown action "grep"/);
	});
});

describe("runScriptsAction (shared by both adapters)", () => {
	it("inspect returns the full sha256 header plus source", async () => {
		const store = new ScriptStore({ now: () => 1_000 });
		store.save({ name: "greet", source: "echo hi" });
		const result = await runScriptsAction(store, { action: "inspect", name: "greet" });
		assert.equal(result.isError, undefined);
		const rec = store.inspect("greet")!;
		assert.equal(result.text, `${rec.name} · r${rec.revision} · sha256:${rec.sha256}\n\necho hi`);
	});

	it("inspect without a name and with an unknown name are errors", async () => {
		const store = new ScriptStore({ now: () => 1_000 });
		const noName = await runScriptsAction(store, { action: "inspect" });
		assert.equal(noName.isError, true);
		assert.match(noName.text, /`name` is required/);
		const unknown = await runScriptsAction(store, { action: "inspect", name: "nope" });
		assert.equal(unknown.isError, true);
		assert.match(unknown.text, /Unknown script "nope"/);
	});

	it("remove succeeds, triggers persist, and a second remove is an error", async () => {
		const store = new ScriptStore({ now: () => 1_000 });
		store.save({ name: "doomed", source: "echo bye" });
		let persisted = 0;
		const removed = await runScriptsAction(store, { action: "remove", name: "doomed" }, {
			persist: () => {
				persisted += 1;
			},
		});
		assert.equal(removed.isError, undefined);
		assert.match(removed.text, /Removed script doomed/);
		assert.equal(persisted, 1, "remove must trigger the persist callback");
		assert.equal(store.list().length, 0);

		const again = await runScriptsAction(store, { action: "remove", name: "doomed" }, { persist: () => {} });
		assert.equal(again.isError, true);
	});

	it("an unknown action is an error", async () => {
		const result = await runScriptsAction(new ScriptStore({ now: () => 1_000 }), { action: "repl" });
		assert.equal(result.isError, true);
		assert.match(result.text, /unknown action "repl"/);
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
