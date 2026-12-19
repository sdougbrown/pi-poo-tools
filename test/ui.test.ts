import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { EventDeliveryDetails } from "../src/event-bus.ts";
import { EVENT_CUSTOM_TYPE, parseFeedContent, parseLegacyEventContent } from "../src/event-bus.ts";
import { createEventMessageRenderer } from "../src/ui.ts";

type EventCustomMessage = Parameters<ReturnType<typeof createEventMessageRenderer>>[0];

interface RecordedTheme {
	fg(color: string, text: string): string;
	bg(color: string, text: string): string;
	bold(text: string): string;
	bgCalls: Array<{ color: string; text: string }>;
	fgCalls: Array<{ color: string; text: string }>;
}

function createPlainTheme(): RecordedTheme {
	const bgCalls: Array<{ color: string; text: string }> = [];
	const fgCalls: Array<{ color: string; text: string }> = [];
	return {
		bgCalls,
		fgCalls,
		fg(color, text) {
			fgCalls.push({ color, text });
			return text;
		},
		bg(color, text) {
			bgCalls.push({ color, text });
			return text;
		},
		bold(text) {
			return text;
		},
	};
}

function makeMessage(
	content: string,
	details?: EventDeliveryDetails,
): EventCustomMessage {
	return {
		role: "custom",
		customType: EVENT_CUSTOM_TYPE,
		content,
		display: true,
		details,
		timestamp: 1,
	};
}

function renderCard(
	message: EventCustomMessage,
	opts: { expanded: boolean; outputPad?: number; width?: number },
): { lines: string[]; theme: RecordedTheme } {
	const theme = createPlainTheme();
	const renderer = createEventMessageRenderer();
	const component = renderer(
		message,
		{ expanded: opts.expanded, outputPad: opts.outputPad ?? 1 },
		theme as never,
	);
	assert.ok(component, "renderer must return a component");
	return { lines: component.render(opts.width ?? 80), theme };
}

function buildPrChecksOutput(): string[] {
	const lines: string[] = [
		"Refreshing checks status every 10 seconds. Press Ctrl+C to quit.",
		"",
	];
	for (let i = 1; i <= 185; i++) {
		lines.push(`Refresh ${i}: 3 pending, 2 passed`);
	}
	lines.push(
		"All checks were successful",
		"0 cancelled, 0 failing, 5 successful, 0 skipped, and 0 pending checks",
		"build           pass    1m42s  https://github.com/sdougbrown/daywatch/actions/runs/1",
		"lint            pass    28s    https://github.com/sdougbrown/daywatch/actions/runs/2",
		"typecheck       pass    31s    https://github.com/sdougbrown/daywatch/actions/runs/3",
		"unit-tests      pass    3m12s  https://github.com/sdougbrown/daywatch/actions/runs/4",
	);
	return lines;
}

describe("createEventMessageRenderer padding and width", () => {
	it("matches Pi CustomMessageComponent Box padding and customMessageBg fill", () => {
		const msg = makeMessage("<job id=\"j1\" tool=\"bash\" outcome=\"completed\" exit_code=\"0\" elapsed_ms=\"450\">\nok\n</job>", {
			items: [
				{
					kind: "job",
					seq: 1,
					id: "j1",
					tool: "bash",
					outcome: "completed",
					exitCode: 0,
					elapsedMs: 450,
					body: "ok",
				},
			],
			count: 1,
			jobCount: 1,
			feedCount: 0,
			trigger: "job",
			delivery: "steer",
			coalesced: false,
			wokeIdle: false,
			unattendedWakeCount: 0,
			droppedCount: 0,
		});

		const { lines, theme } = renderCard(msg, { expanded: false, outputPad: 2, width: 60 });
		assert.ok(theme.bgCalls.length > 0);
		assert.ok(theme.bgCalls.every((call) => call.color === "customMessageBg"));
		// Top and bottom padding rows are blank and full width.
		assert.equal(lines[0], " ".repeat(60));
		assert.equal(lines[lines.length - 1], " ".repeat(60));
		for (const line of lines) {
			assert.equal(visibleWidth(line), 60);
		}
		// Content lines carry exactly outputPad=2 spaces on the left and at least 2 on the right.
		const headerLine = lines[1]!;
		assert.ok(headerLine.startsWith("  ✓ j1"));
		assert.ok(headerLine.endsWith("  "));
	});

	it("wraps long lines safely inside horizontal padding", () => {
		const longWord = "https://example.com/" + "segment/".repeat(20);
		const msg = makeMessage("", {
			items: [
				{
					kind: "job",
					seq: 1,
					id: "j9",
					tool: "bash",
					outcome: "completed",
					elapsedMs: 2000,
					body: `output: ${longWord}`,
				},
			],
			count: 1,
			jobCount: 1,
			feedCount: 0,
			trigger: "job",
			delivery: "steer",
			coalesced: false,
			wokeIdle: false,
			unattendedWakeCount: 0,
			droppedCount: 0,
		});

		const { lines } = renderCard(msg, { expanded: true, outputPad: 1, width: 40 });
		assert.ok(lines.length > 4);
		for (const line of lines) {
			assert.equal(visibleWidth(line), 40);
		}
	});

	it("never exceeds terminal width on wide-emoji feed payloads or narrow widths", () => {
		const emojiPayload = {
			events: [
				{
					author: "umpire-bot[bot]",
					body: `This PR is marked ready for review. ${"x".repeat(40)} **HOME RUN!** ⚾🎉\n\n#### Plan\n- Check wide emoji wrapping ⚾🎉⚾🎉`,
				},
			],
		};
		const escapedData = JSON.stringify(emojiPayload)
			.replaceAll("&", "&amp;")
			.replaceAll("<", "&lt;")
			.replaceAll(">", "&gt;")
			.replaceAll('"', "&quot;");
		const rawXml = `<feed name="git-feedback"><data>${escapedData}</data>This PR is marked ready... **HOME RUN!** ⚾🎉</feed>`;
		const parsed = parseFeedContent(rawXml, "git-feedback");
		const msg = makeMessage(rawXml, {
			items: [
				{
					kind: "feed",
					seq: 1,
					id: "git-feedback",
					feedName: parsed.feedName,
					body: parsed.body,
					data: parsed.data,
				},
			],
			count: 1,
			jobCount: 0,
			feedCount: 1,
			trigger: "feed",
			delivery: "followUp",
			coalesced: false,
			wokeIdle: false,
			unattendedWakeCount: 0,
			droppedCount: 0,
		});

		for (const width of [174, 2]) {
			for (const expanded of [false, true]) {
				const { lines } = renderCard(msg, { expanded, outputPad: 1, width });
				for (const line of lines) {
					assert.ok(
						visibleWidth(line) <= width,
						`expected visibleWidth <= ${width} (expanded=${expanded}), got ${visibleWidth(line)} for ${JSON.stringify(line)}`,
					);
				}
			}
		}

		// Legacy XML fallback path without details at width 174 and 2.
		for (const width of [174, 2]) {
			for (const expanded of [false, true]) {
				const { lines } = renderCard(makeMessage(rawXml, undefined), { expanded, outputPad: 1, width });
				for (const line of lines) {
					assert.ok(visibleWidth(line) <= width);
				}
			}
		}

		assert.deepEqual(renderCard(msg, { expanded: false, outputPad: 1, width: 0 }).lines, []);
	});
});

describe("createEventMessageRenderer job cards", () => {
	it("shows tail-first preview when collapsed and full output plus log footer when expanded", () => {
		const outputLines = buildPrChecksOutput();
		const fullBody = outputLines.join("\n");
		const logPath = "/tmp/pi-poo-tools/pid-1296363/bash-1797664602190-109.out.log";
		const msg = makeMessage(`<job id="j20" tool="bash" outcome="completed" exit_code="0" elapsed_ms="381391" log="${logPath}">\n${fullBody}\n</job>`, {
			items: [
				{
					kind: "job",
					seq: 1,
					id: "j20",
					tool: "bash",
					outcome: "completed",
					exitCode: 0,
					elapsedMs: 381391,
					summary: "gh pr checks 130 --watch",
					body: fullBody,
					logPath,
				},
			],
			count: 1,
			jobCount: 1,
			feedCount: 0,
			trigger: "job",
			delivery: "steer",
			coalesced: false,
			wokeIdle: false,
			unattendedWakeCount: 0,
			droppedCount: 0,
		});

		const collapsed = renderCard(msg, { expanded: false, width: 90 }).lines.join("\n");
		assert.doesNotMatch(collapsed, /<job\b|<\/job>|\[poo\] 1 job|exit 0/);
		assert.match(collapsed, /✓ j20 · bash · 6m21s · gh pr checks 130 --watch/);
		assert.match(collapsed, /… 187 earlier lines \(ctrl\+o to expand\)/);
		assert.doesNotMatch(collapsed, /Refreshing checks status/);
		assert.match(collapsed, /All checks were successful/);
		assert.match(collapsed, /unit-tests\s+pass\s+3m12s/);
		assert.doesNotMatch(collapsed, /log: \/tmp\//);

		const expanded = renderCard(msg, { expanded: true, width: 90 }).lines.join("\n");
		assert.doesNotMatch(expanded, /<job\b|<\/job>/);
		assert.match(expanded, /Refreshing checks status/);
		assert.match(expanded, /unit-tests\s+pass\s+3m12s/);
		assert.match(expanded, new RegExp(`log: ${logPath}`));
	});

	it("renders outcome icons, semantic colors, non-zero exit codes, and signals", () => {
		const failedMsg = makeMessage("", {
			items: [
				{
					kind: "job",
					seq: 1,
					id: "j21",
					tool: "bash",
					outcome: "failed",
					exitCode: 2,
					elapsedMs: 2000,
					body: "boom <detail> & \"more\"",
				},
			],
			count: 1,
			jobCount: 1,
			feedCount: 0,
			trigger: "job",
			delivery: "steer",
			coalesced: false,
			wokeIdle: false,
			unattendedWakeCount: 0,
			droppedCount: 0,
		});
		const failed = renderCard(failedMsg, { expanded: false, width: 80 });
		const failedText = failed.lines.join("\n");
		assert.match(failedText, /✗ j21 · bash · 2\.0s · failed · exit 2/);
		assert.match(failedText, /boom <detail> & "more"/);
		assert.ok(failed.theme.fgCalls.some((c) => c.color === "error" && c.text.includes("✗ j21")));

		const cancelledMsg = makeMessage("", {
			items: [
				{
					kind: "job",
					seq: 1,
					id: "j22",
					tool: "bash",
					outcome: "cancelled",
					signal: "SIGTERM",
					elapsedMs: 450,
					body: "",
				},
			],
			count: 1,
			jobCount: 1,
			feedCount: 0,
			trigger: "job",
			delivery: "steer",
			coalesced: false,
			wokeIdle: false,
			unattendedWakeCount: 0,
			droppedCount: 0,
		});
		const cancelled = renderCard(cancelledMsg, { expanded: false, width: 80 });
		assert.match(cancelled.lines.join("\n"), /⊘ j22 · bash · 450ms · cancelled · SIGTERM/);
		assert.ok(cancelled.theme.fgCalls.some((c) => c.color === "warning" && c.text.includes("⊘ j22")));
	});
});

describe("createEventMessageRenderer feed cards with <data>", () => {
	const rawData = {
		events: [
			{
				id: "e28701",
				type: "head_changed",
				target: "https://github.com/sdougbrown/daywatch/pull/130",
			},
			{
				id: "e28702",
				type: "revision_thread",
				author: "sdougbrown",
				body: 'Check "<Header />" & "Footer"',
			},
		],
	};
	const escapedData = JSON.stringify(rawData)
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
	const rawFeedXml =
		`<feed name="git-feedback"><data>${escapedData}</data>` +
		"git-feedback: 4 new feedback event(s) on https://github.com/sdougbrown/daywatch/pull/130\n" +
		"e28701 head_changed target https://github.com/sdougbrown/daywatch/pull/130\n" +
		"e28702 revision thread by sdougbrown: Check &quot;&lt;Header /&gt;&quot; &amp; &quot;Footer&quot;" +
		"</feed>";

	it("hides <data> and XML in collapsed view, and pretty-prints unescaped JSON in expanded view", () => {
		const parsed = parseFeedContent(rawFeedXml, "git-feedback");
		const msg = makeMessage(rawFeedXml, {
			items: [
				{
					kind: "feed",
					seq: 1,
					id: "git-feedback",
					feedName: parsed.feedName,
					body: parsed.body,
					data: parsed.data,
				},
			],
			count: 1,
			jobCount: 0,
			feedCount: 1,
			trigger: "feed",
			delivery: "followUp",
			coalesced: false,
			wokeIdle: false,
			unattendedWakeCount: 0,
			droppedCount: 0,
		});

		const collapsed = renderCard(msg, { expanded: false, width: 96 });
		const collapsedText = collapsed.lines.join("\n");
		assert.doesNotMatch(collapsedText, /<feed\b|<\/feed>|<data>|<\/data>|&quot;|&lt;|&gt;|&amp;/);
		assert.match(collapsedText, / git-feedback/);
		assert.match(collapsedText, /git-feedback: 4 new feedback event\(s\)/);
		assert.match(collapsedText, /e28702 revision thread by sdougbrown: Check "<Header \/>" & "Footer"/);
		assert.doesNotMatch(collapsedText, /"events"/);
		assert.match(collapsedText, /\(\+data · ctrl\+o to expand\)/);
		assert.ok(collapsed.theme.fgCalls.some((c) => c.color === "accent" && c.text.includes("git-feedback")));

		const expanded = renderCard(msg, { expanded: true, width: 96 }).lines.join("\n");
		assert.doesNotMatch(expanded, /<feed\b|<\/feed>|<data>|<\/data>|&quot;|&lt;|&gt;|&amp;/);
		assert.match(expanded, /── data ──/);
		assert.match(expanded, /"events": \[/);
		assert.match(expanded, /"body": "Check \\"<Header \/>\\" & \\"Footer\\""/);
	});

	it("keeps head lines for long feeds and combines truncation with +data hint", () => {
		const bodyLines = Array.from({ length: 10 }, (_, i) => `feed line ${i + 1}`);
		const msg = makeMessage("", {
			items: [
				{
					kind: "feed",
					seq: 1,
					id: "f1",
					feedName: "alerts",
					from: "ops-bot",
					body: bodyLines.join("\n"),
					data: '{"count":10}',
				},
			],
			count: 1,
			jobCount: 0,
			feedCount: 1,
			trigger: "feed",
			delivery: "followUp",
			coalesced: false,
			wokeIdle: false,
			unattendedWakeCount: 0,
			droppedCount: 0,
		});

		const collapsed = renderCard(msg, { expanded: false, width: 80 }).lines.join("\n");
		assert.match(collapsed, / alerts · ops-bot/);
		assert.match(collapsed, /feed line 1/);
		assert.match(collapsed, /feed line 6/);
		assert.doesNotMatch(collapsed, /feed line 7/);
		assert.match(collapsed, /… 4 more lines · \+data \(ctrl\+o to expand\)/);
	});
});

describe("createEventMessageRenderer coalesced batches and legacy fallback", () => {
	it("renders coalesced job + feed batches with a clean summary header", () => {
		const msg = makeMessage("", {
			items: [
				{
					kind: "job",
					seq: 1,
					id: "j5",
					tool: "bash",
					outcome: "completed",
					elapsedMs: 1200,
					body: "line 1\nline 2\nline 3\nline 4\nline 5",
				},
				{
					kind: "feed",
					seq: 2,
					id: "f2",
					feedName: "slack",
					from: "alice",
					body: "heads up: deploy complete",
				},
			],
			count: 2,
			jobCount: 1,
			feedCount: 1,
			trigger: "job",
			delivery: "steer",
			coalesced: true,
			wokeIdle: true,
			unattendedWakeCount: 1,
			droppedCount: 0,
		});

		const text = renderCard(msg, { expanded: false, width: 80 }).lines.join("\n");
		assert.match(text, /1 job · 1 feed/);
		assert.match(text, /✓ j5 · bash · 1\.2s/);
		assert.match(text, /… 1 earlier line \(ctrl\+o to expand\)/);
		assert.match(text, / slack · alice/);
		assert.match(text, /heads up: deploy complete/);
	});

	it("parses legacy XML messages when details are missing", () => {
		const legacyXml =
			'<job id="j12" tool="bash" outcome="failed" exit_code="1" elapsed_ms="5400" log="/tmp/j12.log">\n' +
			"err: &lt;boom&gt; &amp; &quot;fail&quot;\n" +
			"</job>\n\n" +
			'<feed name="git-feedback" from="gh"><data>{&quot;ok&quot;:true}</data>PR updated &apos;now&apos;</feed>';

		const parsed = parseLegacyEventContent(legacyXml);
		assert.equal(parsed.length, 2);

		const rendered = renderCard(makeMessage(legacyXml, undefined), { expanded: false, width: 80 }).lines.join("\n");
		assert.doesNotMatch(rendered, /<job\b|<\/job>|<feed\b|<\/feed>|<data>|&lt;|&gt;|&quot;|&amp;|&apos;/);
		assert.match(rendered, /1 job · 1 feed/);
		assert.match(rendered, /✗ j12 · bash · 5\.4s · failed · exit 1/);
		assert.match(rendered, /err: <boom> & "fail"/);
		assert.match(rendered, / git-feedback · gh/);
		assert.match(rendered, /PR updated 'now'/);
		assert.match(rendered, /\(\+data · ctrl\+o to expand\)/);
	});

	it("normalizes legacy QueueItem entries stored in details.items", () => {
		const legacyDetails = {
			items: [
				{
					kind: "job",
					seq: 1,
					id: "j3",
					timestamp: 1,
					delivery: "steer",
					onIdle: "wake",
					payload: {
						id: "j3",
						tool: "bash",
						kind: "bounded",
						outcome: "completed",
						exitCode: 0,
						elapsedMs: 1500,
						stdout: "all good\n",
						stderr: "",
					},
				},
				{
					kind: "feed",
					seq: 2,
					id: "f1",
					feedName: "timer",
					timestamp: 2,
					delivery: "followUp",
					onIdle: "wake",
					content: '<feed name="timer">check in &amp; verify</feed>',
				},
			],
			count: 2,
			jobCount: 1,
			feedCount: 1,
			trigger: "job",
			delivery: "steer",
			coalesced: true,
			wokeIdle: false,
			unattendedWakeCount: 0,
			droppedCount: 0,
		} as unknown as EventDeliveryDetails;

		const rendered = renderCard(makeMessage("", legacyDetails), { expanded: false, width: 80 }).lines.join("\n");
		assert.doesNotMatch(rendered, /<feed\b|&amp;/);
		assert.match(rendered, /✓ j3 · bash · 1\.5s/);
		assert.match(rendered, /all good/);
		assert.match(rendered, / timer/);
		assert.match(rendered, /check in & verify/);
	});

	it("renders plain warning text when details.items is empty", () => {
		const msg = makeMessage("Job j4 has reached 90% of its timeout budget.", {
			items: [],
			count: 0,
			jobCount: 0,
			feedCount: 0,
			trigger: "job",
			delivery: "steer",
			coalesced: false,
			wokeIdle: false,
			unattendedWakeCount: 0,
			droppedCount: 0,
		});
		const rendered = renderCard(msg, { expanded: false, width: 80 }).lines.join("\n");
		assert.match(rendered, /Job j4 has reached 90% of its timeout budget\./);
	});

	it("survives corrupt details.items, non-array or null content blocks, non-finite outputPad, and NaN width", () => {
		const corruptDetails = {
			items: [
				{
					kind: "job",
					seq: 1,
					id: 42,
					tool: "bash",
					outcome: "unknown_outcome",
					elapsedMs: Number.NaN,
					summary: 123,
					logPath: ["bad"],
					body: "still visible",
				},
				{
					kind: "feed",
					seq: 2,
					id: null,
					feedName: "alerts",
					from: 99,
					data: [1, 2],
					body: "feed body",
				},
			],
			count: 2,
			jobCount: 1,
			feedCount: 1,
			trigger: "job",
			delivery: "steer",
			coalesced: true,
			wokeIdle: false,
			unattendedWakeCount: 0,
			droppedCount: 0,
		} as unknown as EventDeliveryDetails;

		for (const expanded of [false, true]) {
			const rendered = renderCard(makeMessage("", corruptDetails), {
				expanded,
				outputPad: Number.POSITIVE_INFINITY,
				width: 80,
			}).lines.join("\n");
			assert.match(rendered, /✓ j1 · bash · 0ms/);
			assert.match(rendered, /still visible/);
			assert.match(rendered, /alerts/);
			assert.match(rendered, /feed body/);
		}

		// NaN outputPad falls back to 1; NaN width returns [].
		assert.ok(renderCard(makeMessage("", corruptDetails), { expanded: false, outputPad: Number.NaN, width: 80 }).lines.length > 0);
		assert.deepEqual(renderCard(makeMessage("", corruptDetails), { expanded: false, width: Number.NaN }).lines, []);

		// Non-array content and arrays containing null blocks must not throw.
		for (const badContent of [null, undefined, 42, [null, { type: "text", text: 123 }, { type: "text", text: "ok block" }]]) {
			const msg = { ...makeMessage("", undefined), content: badContent } as unknown as EventCustomMessage;
			const rendered = renderCard(msg, { expanded: false, width: 80 }).lines.join("\n");
			if (Array.isArray(badContent)) {
				assert.match(rendered, /ok block/);
			} else {
				assert.match(rendered, /\(empty event\)/);
			}
		}
	});
});
