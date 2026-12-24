/**
 * @dougbots/poo-tools-core — the harness-agnostic engine behind poo's tools.
 *
 * Everything here runs without a harness: bash execution with oppi-style
 * teardown, bounded jobs and session services, the coalescing event bus,
 * the agent-feeds bridge (configured, timer, and ad-hoc feeds), saved
 * versioned scripts, the shell guard, and output truncation with spill
 * pointers. Harness adapters (packages/pi, packages/opencode) register the
 * tools and inject delivery: an idle probe, a message sink, and a
 * persistence port for scripts.
 */
export * from "./bash-runner.ts"
export * from "./coaching.ts"
export * from "./event-bus.ts"
export * from "./feeds-bridge.ts"
export * from "./job-flow.ts"
export * from "./job-manager.ts"
export * from "./output.ts"
export * from "./scripts-store.ts"
export * from "./settings.ts"
export * from "./shell-guard.ts"
export * from "./timer-feed.ts"
export * from "./types.ts"
