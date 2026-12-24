import { loadConfig, parsePooToolsSettings, type PooToolsConfig } from "./types.ts";

export interface ResolveConfigOptions {
	env?: Readonly<Record<string, string | undefined>>;
	/** Adapter-supplied settings block, already merged from the harness's own
	 * sources (files, APIs). Core never reads settings from disk. */
	settings?: unknown;
	/** Env namespace for overrides; the harness-neutral default is
	 * `POO_TOOLS_` — adapters state their own (pi: `PI_POO_`). */
	envPrefix?: string;
}

/**
 * Resolve full `PooToolsConfig` from defaults, an adapter-supplied `settings`
 * object, and `env` overrides namespaced by `envPrefix`. Precedence:
 * `env` > `settings` > defaults. Pure: never reads from disk — each harness
 * adapter owns its settings sources and passes the merged block in.
 */
export function resolveConfig(options: ResolveConfigOptions = {}): PooToolsConfig {
	const env = options.env ?? process.env;
	const settings = options.settings !== undefined ? parsePooToolsSettings(options.settings) : {};
	return loadConfig(env, settings, { envPrefix: options.envPrefix });
}
