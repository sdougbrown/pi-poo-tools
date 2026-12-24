# `@dougbots/poo-tools-opencode`

Brings [poo](https://gopoo.dev)'s event-driven async jobs, session services, feeds, and saved bash scripts to [OpenCode](https://opencode.ai) 2.6+. Built on [`@dougbots/poo-tools-core`](https://www.npmjs.com/package/@dougbots/poo-tools-core) and [`@dougbots/agent-feeds-core`](https://www.npmjs.com/package/@dougbots/agent-feeds-core).

> **Complements the built-in `bash` tool** rather than replacing it: quick foreground commands stay on `bash`; long-running commands, background work, session services (`nohup ... &` / `setsid ... &`), and saved scripts go through `job`.

## Install

```jsonc
// opencode.json(c)
{
  "plugins": [
    { "package": "@dougbots/poo-tools-opencode", "options": { "pooTools": { "autoBgMs": 120000 } } }
  ]
}
```

## Tools

| Tool | Purpose |
|---|---|
| `job` | Runs a shell command or saved script (`saved`) as a managed job. Foreground calls auto-promote to background after `autoBgMs` (default `120s`). Supports `background: true`, trailing `&`, and session services. Uses `oppi` `SIGINT`-group → `SIGKILL` teardown, file-backed stdio, and 1/3-head + 2/3-tail truncation with spill pointers. |
| `jobs` | Unified management across bounded jobs, services, and feeds: `list` / `inspect` / `cancel` / `detach`. Unchanged repeat polls are refused while bounded jobs run. |
| `feeds` | Unified feed tool: configured manifest feeds, built-in `timer` (`scope: { schedule: "10m" }`, Go duration or 5-field cron), and ad-hoc JSON-lines bash feeds, with `once: true` and `until_job: "j1"`. |
| `scripts` | Named, versioned bash scripts (`list` / `save` / `inspect` / `remove`), persisted per session across resume. |

Job completions and feed events arrive as session messages (`steer` injects at the next step boundary and wakes an idle session; `followUp` queues a follow-up turn) — no polling.

## Configuration

Options under the plugin entry's `options.pooTools`, overridden by `POO_TOOLS_*` env vars. Same fields and defaults as the Pi adapter (`autoBgMs`, `jobTimeoutMs`, `maxJobTimeoutMs`, `maxRunning`, `maxFeeds`, `sleepThresholdS`, `maxUnattendedWakes`, `onIdle`, `showHints`) — see the [poo-tools README](https://github.com/sdougbrown/poo-tools#readme).

## Status

Scaffold: server part complete and integration-tested against a mock plugin context; a live OpenCode drive plus the TUI part (footer counts, `/bg`, keybind) follow once `agent-feeds` ships OpenCode push delivery and this package is driven end to end.

## Development

```bash
npm run check   # at the monorepo root: builds core, typechecks and tests every package
```
