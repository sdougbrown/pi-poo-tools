import { createHash } from "node:crypto";
import type { ResolvedScript, ScriptRecord } from "./types.ts";

export const MAX_SCRIPT_NAME_LEN = 64;
export const SCRIPT_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export interface SaveScriptInput {
	name: string;
	source: string;
	description?: string;
}

export type SaveScriptResult =
	| { ok: true; record: ScriptRecord; changed: boolean }
	| { ok: false; message: string };

export type RemoveScriptResult =
	| { ok: true; record: ScriptRecord }
	| { ok: false; message: string };

export interface ScriptStoreOptions {
	now?: () => number;
}

export interface ScriptCommand {
	command: string;
	env?: Record<string, string>;
}

function sha256Hex(source: string): string {
	return createHash("sha256").update(source, "utf8").digest("hex");
}

function cloneScriptRecord(record: ScriptRecord): ScriptRecord {
	return { ...record };
}

function normalizeDescription(description: string | undefined): string | undefined {
	if (description === undefined) return undefined;
	const trimmed = description.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function validateScriptName(name: string): string | undefined {
	if (!name) return "A script name is required.";
	if (name.length > MAX_SCRIPT_NAME_LEN || !SCRIPT_NAME_PATTERN.test(name)) {
		return `Script name ${JSON.stringify(name)} must start with a letter or digit and contain only letters, digits, "_", "." and "-" (max ${MAX_SCRIPT_NAME_LEN} chars).`;
	}
	return undefined;
}

export function shellQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Wrap a resolved bash script so positional arguments are bound safely to
 * `$1`, `$2`, ... without shell injection and without consuming stdin.
 */
export function buildScriptCommand(resolved: ResolvedScript, args: readonly string[] = []): ScriptCommand {
	const parts = ["bash", "-c", "--", shellQuote(resolved.source), shellQuote(resolved.name)];
	for (const arg of args) {
		parts.push(shellQuote(arg));
	}
	return { command: parts.join(" ") };
}

/**
 * Session-scoped store of versioned bash scripts (port of `poo/core/scripts.go`).
 * Replacing a script bumps its revision and only affects future calls; running
 * jobs and feeds keep the `ResolvedScript` snapshot they resolved.
 */
export class ScriptStore {
	private readonly now: () => number;
	private readonly scripts = new Map<string, ScriptRecord>();
	private readonly lastRevisions = new Map<string, number>();

	constructor(options?: ScriptStoreOptions) {
		this.now = options?.now ?? (() => Date.now());
	}

	save(input: SaveScriptInput): SaveScriptResult {
		const nameError = validateScriptName(input.name);
		if (nameError !== undefined) {
			return { ok: false, message: nameError };
		}
		if (input.source.trim().length === 0) {
			return { ok: false, message: "Script source must not be empty." };
		}

		const sha256 = sha256Hex(input.source);
		const description = normalizeDescription(input.description);
		const existing = this.scripts.get(input.name);

		if (existing && existing.sha256 === sha256 && existing.description === description) {
			return { ok: true, record: cloneScriptRecord(existing), changed: false };
		}

		const now = this.now();
		const nextRevision = (this.lastRevisions.get(input.name) ?? 0) + 1;
		const record: ScriptRecord = {
			name: input.name,
			engine: "bash",
			source: input.source,
			description,
			revision: nextRevision,
			sha256,
			createdAt: existing?.createdAt ?? now,
			updatedAt: now,
		};

		this.scripts.set(input.name, record);
		this.lastRevisions.set(input.name, nextRevision);
		return { ok: true, record: cloneScriptRecord(record), changed: true };
	}

	list(): ScriptRecord[] {
		const names = [...this.scripts.keys()].sort();
		return names.map((name) => cloneScriptRecord(this.scripts.get(name)!));
	}

	inspect(name: string): ScriptRecord | undefined {
		const record = this.scripts.get(name);
		return record ? cloneScriptRecord(record) : undefined;
	}

	remove(name: string): RemoveScriptResult {
		const existing = this.scripts.get(name);
		if (!existing) {
			return { ok: false, message: `Unknown saved script ${JSON.stringify(name)}.` };
		}
		this.scripts.delete(name);
		return { ok: true, record: cloneScriptRecord(existing) };
	}

	resolve(name: string): ResolvedScript | undefined {
		const record = this.scripts.get(name);
		if (!record) return undefined;
		return {
			name: record.name,
			engine: record.engine,
			source: record.source,
			revision: record.revision,
			sha256: record.sha256,
		};
	}

	exportState(): ScriptRecord[] {
		return this.list();
	}

	importState(records: readonly ScriptRecord[]): void {
		this.scripts.clear();
		for (const raw of records) {
			if (!raw || typeof raw.name !== "string" || typeof raw.source !== "string") continue;
			if (validateScriptName(raw.name) !== undefined) continue;
			if (raw.source.trim().length === 0) continue;
			const revision = Number.isInteger(raw.revision) && raw.revision > 0 ? raw.revision : 1;
			const record: ScriptRecord = {
				name: raw.name,
				engine: "bash",
				source: raw.source,
				description: normalizeDescription(typeof raw.description === "string" ? raw.description : undefined),
				revision,
				sha256: typeof raw.sha256 === "string" && raw.sha256.length > 0 ? raw.sha256 : sha256Hex(raw.source),
				createdAt: typeof raw.createdAt === "number" ? raw.createdAt : this.now(),
				updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : this.now(),
			};
			this.scripts.set(record.name, record);
			const prevRev = this.lastRevisions.get(record.name) ?? 0;
			if (revision > prevRev) this.lastRevisions.set(record.name, revision);
		}
	}
}
