# poo-tools

poo's event-driven async jobs, session services, feeds, saved bash scripts, and `oppi` execution hygiene for agent harnesses. The concept and semantics come from [poo](https://gopoo.dev); the engine is harness-agnostic and each adapter registers it natively.

## Packages

| Package | Purpose |
|---|---|
| [`@dougbots/poo-tools-core`](./packages/core) | The engine: bash runner with oppi teardown, bounded jobs and services, coalescing event bus, agent-feeds bridge, timer feed, saved versioned scripts, shell guard, output truncation. Built on [`@dougbots/agent-feeds-core`](https://www.npmjs.com/package/@dougbots/agent-feeds-core). |
| [`@dougbots/pi-poo-tools`](./packages/pi) | Pi extension: `bash`/`jobs`/`feeds`/`scripts` tools, `/bg` + `ctrl+shift+b`, footer status. Install with `pi install npm:@dougbots/pi-poo-tools`. |
| [`@dougbots/poo-tools-opencode`](./packages/opencode) | OpenCode 2 plugin: `job`/`jobs`/`feeds`/`scripts` tools complementing the built-in `bash`, with event delivery through the OpenCode session inbox. |

## Development

```bash
npm install          # links the workspace packages
npm run check        # builds core dist, then typecheck + tests for every package
```

Pi adapter development uses `pi -e ./packages/pi/src/index.ts` for a one-session trial (see the package README). The pi package imports `@dougbots/poo-tools-core` through the workspace link, so build core first — `npm run check` does this for you.
