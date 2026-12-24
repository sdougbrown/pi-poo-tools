import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { loadConfig } from "../src/types.ts";
import { resolveConfig } from "../src/settings.ts";
import { DEFAULT_AUTO_BG_MS, MAX_FEED_INSTANCES } from "../src/types.ts";

describe("resolveConfig (pure: adapters own their settings sources)", () => {
	it("layers settings over defaults without touching disk", () => {
		const cfg = resolveConfig({ env: {}, settings: { maxFeeds: 5, onIdle: "hold" } });
		assert.equal(cfg.maxFeeds, 5);
		assert.equal(cfg.onIdle, "hold");
		assert.equal(cfg.autoBgMs, DEFAULT_AUTO_BG_MS);
	});

	it("env overrides settings under the given prefix; the default prefix is PI_POO_", () => {
		assert.equal(resolveConfig({ env: { PI_POO_MAX_FEEDS: "9" }, settings: { maxFeeds: 5 } }).maxFeeds, 9);
		// A foreign namespace does not leak into the default one.
		assert.equal(resolveConfig({ env: { POO_TOOLS_MAX_FEEDS: "7" }, settings: { maxFeeds: 5 } }).maxFeeds, 5);
	});

	it("a custom envPrefix reads its own namespace and ignores PI_POO_*", () => {
		const cfg = resolveConfig({
			env: { POO_TOOLS_MAX_FEEDS: "7", PI_POO_MAX_FEEDS: "9" },
			envPrefix: "POO_TOOLS_",
		});
		assert.equal(cfg.maxFeeds, 7);
	});

	it("loadConfig enforces positive integers on env values", () => {
		assert.equal(loadConfig({ PI_POO_MAX_FEEDS: "0" }).maxFeeds, MAX_FEED_INSTANCES);
		assert.equal(loadConfig({ PI_POO_MAX_FEEDS: "3" }).maxFeeds, 3);
	});
});
