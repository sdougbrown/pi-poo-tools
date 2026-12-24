import { DEFAULT_SLEEP_THRESHOLD_S } from "./types.ts";

export type SleepOrNoopResult =
	| { blocked: true; kind: "sleep" | "noop"; detail: string }
	| { blocked: false };

export interface BashLaunchClassification {
	kind: "foreground" | "background" | "service";
	command: string;
	originalCommand: string;
	autoDetected: boolean;
}

type TokenKind = "word" | "op" | "redir" | "newline";

interface Token {
	kind: TokenKind;
	value: string;
	start: number;
	end: number;
	/** True when token contains `$(...)` or backticks (outside single quotes). */
	hasCmdSub: boolean;
	/** True when token contains unquoted/double-quoted `$VAR`, `${VAR}`, or special parameter expansion. */
	hasVarExpansion: boolean;
	/** True when token contains unquoted glob metacharacters (`*`, `?`, `[`). */
	hasGlob: boolean;
	/** True when token had any quotes or backslash escapes. */
	quoted: boolean;
}

const COMPOUND_KEYWORDS = new Set(["for", "while", "until", "if", "case", "select", "{", "}", "[[", "((", "function"]);
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const DURATION_PART_RE = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/;
const VAR_EXPANSION_START_RE = /[A-Za-z_0-9@*#?$!{-]/;

function isVarExpansionStart(next: string | undefined): boolean {
	return next !== undefined && VAR_EXPANSION_START_RE.test(next);
}

function isRedirectPrefix(word: string): boolean {
	return /^\d*$/.test(word) || word === "&";
}

function tokenize(input: string): { tokens: Token[]; unclosed: boolean } {
	const tokens: Token[] = [];
	let i = 0;
	const n = input.length;
	let unclosed = false;

	while (i < n) {
		const ch = input[i]!;
		if (ch === " " || ch === "\t" || ch === "\r") {
			i++;
			continue;
		}
		if (ch === "\n") {
			tokens.push({ kind: "newline", value: "\n", start: i, end: i + 1, hasCmdSub: false, hasVarExpansion: false, hasGlob: false, quoted: false });
			i++;
			continue;
		}
		// Comment at token boundary.
		if (ch === "#") {
			while (i < n && input[i] !== "\n") i++;
			continue;
		}
		// Line continuation.
		if (ch === "\\" && input[i + 1] === "\n") {
			i += 2;
			continue;
		}

		// Two/three-char operators and redirections.
		const two = input.slice(i, i + 2);
		const three = input.slice(i, i + 3);
		if (three === "<<<" || three === "&>>") {
			tokens.push({ kind: "redir", value: three, start: i, end: i + 3, hasCmdSub: false, hasVarExpansion: false, hasGlob: false, quoted: false });
			i += 3;
			continue;
		}
		if (two === "&&" || two === "||" || two === "|&" || two === ";;") {
			tokens.push({ kind: "op", value: two, start: i, end: i + 2, hasCmdSub: false, hasVarExpansion: false, hasGlob: false, quoted: false });
			i += 2;
			continue;
		}
		if (two === ">>" || two === ">|" || two === "<>" || two === "<<" || two === ">&" || two === "<&" || two === "&>") {
			tokens.push({ kind: "redir", value: two, start: i, end: i + 2, hasCmdSub: false, hasVarExpansion: false, hasGlob: false, quoted: false });
			i += 2;
			continue;
		}
		if (ch === ";" || ch === "|" || ch === "&" || ch === "(" || ch === ")") {
			tokens.push({ kind: "op", value: ch, start: i, end: i + 1, hasCmdSub: false, hasVarExpansion: false, hasGlob: false, quoted: false });
			i++;
			continue;
		}
		if (ch === ">" || ch === "<") {
			tokens.push({ kind: "redir", value: ch, start: i, end: i + 1, hasCmdSub: false, hasVarExpansion: false, hasGlob: false, quoted: false });
			i++;
			continue;
		}

		// Word token (may mix unquoted segments, single/double quotes, escapes, cmd substitutions).
		const start = i;
		let value = "";
		let hasCmdSub = false;
		let hasVarExpansion = false;
		let hasGlob = false;
		let quoted = false;

		while (i < n) {
			const c = input[i]!;
			if (c === " " || c === "\t" || c === "\r" || c === "\n" || c === ";" || c === "|" || c === "&" || c === "(" || c === ")" || c === ">" || c === "<") {
				break;
			}
			if (c === "\\") {
				quoted = true;
				if (i + 1 < n) {
					if (input[i + 1] === "\n") {
						i += 2;
						continue;
					}
					value += input[i + 1]!;
					i += 2;
				} else {
					i++;
				}
				continue;
			}
			if (c === "'") {
				quoted = true;
				i++;
				const close = input.indexOf("'", i);
				if (close === -1) {
					value += input.slice(i);
					i = n;
					unclosed = true;
				} else {
					value += input.slice(i, close);
					i = close + 1;
				}
				continue;
			}
			if (c === '"') {
				quoted = true;
				i++;
				while (i < n && input[i] !== '"') {
					const dc = input[i]!;
					if (dc === "\\" && i + 1 < n) {
						const next = input[i + 1]!;
						if (next === "\n") {
							i += 2;
							continue;
						}
						if (next === '"' || next === "\\" || next === "$" || next === "`") {
							value += next;
							i += 2;
							continue;
						}
					}
					if (dc === "$" && input[i + 1] === "(") {
						hasCmdSub = true;
					} else if (dc === "`") {
						hasCmdSub = true;
					} else if (dc === "$" && isVarExpansionStart(input[i + 1])) {
						hasVarExpansion = true;
					}
					value += dc;
					i++;
				}
				if (i >= n) {
					unclosed = true;
				} else {
					i++;
				}
				continue;
			}
			if (c === "$" && input[i + 1] === "(") {
				hasCmdSub = true;
				// Consume balanced $(...) so inner chars don't split the word prematurely.
				let depth = 0;
				while (i < n) {
					const sc = input[i]!;
					value += sc;
					if (sc === "\\") {
						if (i + 1 < n) {
							value += input[i + 1]!;
							i += 2;
							continue;
						}
					} else if (sc === "'") {
						const close = input.indexOf("'", i + 1);
						if (close === -1) {
							value += input.slice(i + 1);
							i = n;
							unclosed = true;
							break;
						}
						value += input.slice(i + 1, close + 1);
						i = close + 1;
						continue;
					} else if (sc === '"') {
						i++;
						while (i < n && input[i] !== '"') {
							const dc = input[i]!;
							value += dc;
							if (dc === "\\" && i + 1 < n) {
								value += input[i + 1]!;
								i += 2;
								continue;
							}
							i++;
						}
						if (i < n) {
							value += '"';
							i++;
						} else {
							unclosed = true;
							break;
						}
						continue;
					} else if (sc === "(") {
						depth++;
					} else if (sc === ")") {
						depth--;
						if (depth === 0) {
							i++;
							break;
						}
					}
					i++;
				}
				continue;
			}
			if (c === "`") {
				hasCmdSub = true;
				value += c;
				i++;
				while (i < n && input[i] !== "`") {
					if (input[i] === "\\" && i + 1 < n) {
						value += input[i]! + input[i + 1]!;
						i += 2;
						continue;
					}
					value += input[i]!;
					i++;
				}
				if (i < n) {
					value += "`";
					i++;
				} else {
					unclosed = true;
				}
				continue;
			}
			if (c === "$" && isVarExpansionStart(input[i + 1])) {
				hasVarExpansion = true;
			}
			if (c === "*" || c === "?" || c === "[") {
				hasGlob = true;
			}
			value += c;
			i++;
		}

		// Handle fd-prefixed redirections like `2>`, `2>&1`, `1>>`.
		if (!quoted && isRedirectPrefix(value) && i < n && (input[i] === ">" || input[i] === "<")) {
			const nextTwo = input.slice(i, i + 2);
			let op = input[i]!;
			if (input.slice(i, i + 3) === "<<<") op = "<<<";
			else if (nextTwo === ">>" || nextTwo === ">|" || nextTwo === "<>" || nextTwo === "<<" || nextTwo === ">&" || nextTwo === "<&") {
				op = nextTwo;
			}
			i += op.length;
			tokens.push({ kind: "redir", value: value + op, start, end: i, hasCmdSub: false, hasVarExpansion: false, hasGlob: false, quoted: false });
			continue;
		}

		tokens.push({ kind: "word", value, start, end: i, hasCmdSub, hasVarExpansion, hasGlob, quoted });
	}

	return { tokens, unclosed };
}

interface CommandSegment {
	tokens: Token[];
	words: Token[];
	hasRedirect: boolean;
	pipedIn: boolean;
	pipedOut: boolean;
	backgrounded: boolean;
	inSubshell: boolean;
	startsWithCompound: boolean;
}

function splitSegments(tokens: Token[]): CommandSegment[] {
	const segments: CommandSegment[] = [];
	let current: Token[] = [];
	let parenDepth = 0;
	let pipedInNext = false;

	const flush = (pipedOut: boolean, backgrounded: boolean) => {
		if (current.length === 0) {
			pipedInNext = pipedOut;
			return;
		}
		const words: Token[] = [];
		let hasRedirect = false;
		let skipNextAsRedirTarget = false;
		for (const tok of current) {
			if (skipNextAsRedirTarget) {
				skipNextAsRedirTarget = false;
				continue;
			}
			if (tok.kind === "redir") {
				hasRedirect = true;
				skipNextAsRedirTarget = true;
				continue;
			}
			if (tok.kind === "word") {
				words.push(tok);
			}
		}
		const firstNonEnv = words.find((w) => w.quoted || !ENV_ASSIGN_RE.test(w.value));
		const startsWithCompound = firstNonEnv !== undefined && !firstNonEnv.quoted && COMPOUND_KEYWORDS.has(firstNonEnv.value);
		segments.push({
			tokens: current,
			words,
			hasRedirect,
			pipedIn: pipedInNext,
			pipedOut,
			backgrounded,
			inSubshell: current[0]?.kind === "op" && current[0].value === "(",
			startsWithCompound,
		});
		current = [];
		pipedInNext = pipedOut;
	};

	for (const tok of tokens) {
		if (tok.kind === "op" && tok.value === "(") {
			parenDepth++;
			current.push(tok);
			continue;
		}
		if (tok.kind === "op" && tok.value === ")") {
			if (parenDepth > 0) parenDepth--;
			current.push(tok);
			continue;
		}
		if (parenDepth > 0) {
			current.push(tok);
			continue;
		}
		if (tok.kind === "newline" || (tok.kind === "op" && (tok.value === ";" || tok.value === "&&" || tok.value === "||"))) {
			flush(false, false);
			continue;
		}
		if (tok.kind === "op" && tok.value === "&") {
			flush(false, true);
			continue;
		}
		if (tok.kind === "op" && (tok.value === "|" || tok.value === "|&")) {
			flush(true, false);
			continue;
		}
		current.push(tok);
	}
	flush(false, false);
	return segments;
}

function commandBaseName(name: string): string {
	const idx = name.lastIndexOf("/");
	return idx === -1 ? name : name.slice(idx + 1);
}

function stripEnvAssignments(words: Token[]): Token[] {
	let idx = 0;
	while (idx < words.length) {
		const w = words[idx]!;
		if (!w.quoted && ENV_ASSIGN_RE.test(w.value)) {
			idx++;
			continue;
		}
		break;
	}
	return words.slice(idx);
}

function parseSleepSeconds(args: Token[]): number | null {
	if (args.length === 0) return null;
	let total = 0;
	for (const arg of args) {
		if (arg.hasCmdSub || arg.hasGlob) return null;
		const match = DURATION_PART_RE.exec(arg.value);
		if (!match) return null;
		const value = Number(match[1]);
		if (!Number.isFinite(value) || value < 0) return null;
		const unit = match[2] ?? "s";
		switch (unit) {
			case "ms":
				total += value / 1000;
				break;
			case "s":
				total += value;
				break;
			case "m":
				total += value * 60;
				break;
			case "h":
				total += value * 3600;
				break;
			case "d":
				total += value * 86400;
				break;
			default:
				return null;
		}
	}
	return total;
}

/**
 * Inspect a bash command for leading foreground sleeps (`>= thresholdS`) or standalone no-ops.
 * Leaves loops, pipelines, subshells, and `echo`/`printf` with redirects/pipes/substitutions/globs alone.
 */
export function checkSleepOrNoop(command: string, thresholdS = DEFAULT_SLEEP_THRESHOLD_S): SleepOrNoopResult {
	const { tokens, unclosed } = tokenize(command);
	if (unclosed) return { blocked: false };
	const segments = splitSegments(tokens);
	if (segments.length === 0) return { blocked: false };

	const first = segments[0]!;
	if (first.inSubshell || first.startsWithCompound || first.pipedIn || first.pipedOut) {
		return { blocked: false };
	}

	const cmdWords = stripEnvAssignments(first.words);
	if (cmdWords.length === 0) return { blocked: false };

	const cmdName = commandBaseName(cmdWords[0]!.value);
	const args = cmdWords.slice(1);

	if (thresholdS > 0 && cmdName === "sleep") {
		const seconds = parseSleepSeconds(args);
		if (seconds !== null && seconds >= thresholdS) {
			return {
				blocked: true,
				kind: "sleep",
				detail: `leading sleep of ${seconds}s (>= ${thresholdS}s threshold)`,
			};
		}
	}

	// Standalone no-op check: must be the only command, with no pipes or redirections.
	if (segments.length === 1 && !first.hasRedirect) {
		if (cmdName === "true" || cmdName === ":") {
			return {
				blocked: true,
				kind: "noop",
				detail: `standalone no-op command "${cmdName}"`,
			};
		}
		if (cmdName === "echo" || cmdName === "printf") {
			const hasDynamic = cmdWords.some((w) => w.hasCmdSub || w.hasVarExpansion || w.hasGlob);
			if (!hasDynamic) {
				return {
					blocked: true,
					kind: "noop",
					detail: `standalone literal-only "${cmdName}" with no redirects or pipes`,
				};
			}
		}
	}

	return { blocked: false };
}

/**
 * Classify a bash command into foreground, background (trailing `&`), or service (`nohup`/`setsid ... &`).
 * Preserves quoted `&`, `&&`, `|&`, and redirections like `2>&1` as foreground.
 */
export function classifyBashLaunch(command: string): BashLaunchClassification {
	const { tokens, unclosed } = tokenize(command);
	if (unclosed || tokens.length === 0) {
		return { kind: "foreground", command, originalCommand: command, autoDetected: false };
	}

	// Drop trailing newlines only; a trailing `;` means the command did not end in `&`.
	let lastIdx = tokens.length - 1;
	while (lastIdx >= 0 && tokens[lastIdx]!.kind === "newline") lastIdx--;
	if (lastIdx < 0) {
		return { kind: "foreground", command, originalCommand: command, autoDetected: false };
	}

	const last = tokens[lastIdx]!;
	if (last.kind !== "op" || last.value !== "&") {
		return { kind: "foreground", command, originalCommand: command, autoDetected: false };
	}

	// Verify balanced parens before the trailing `&`.
	let depth = 0;
	for (let i = 0; i < lastIdx; i++) {
		const tok = tokens[i]!;
		if (tok.kind === "op" && tok.value === "(") depth++;
		else if (tok.kind === "op" && tok.value === ")") {
			depth--;
			if (depth < 0) {
				return { kind: "foreground", command, originalCommand: command, autoDetected: false };
			}
		}
	}
	if (depth !== 0 || lastIdx === 0) {
		return { kind: "foreground", command, originalCommand: command, autoDetected: false };
	}

	const innerRaw = command.slice(0, last.start).trimEnd();
	if (innerRaw.length === 0) {
		return { kind: "foreground", command, originalCommand: command, autoDetected: false };
	}

	// Inspect whether the command before `&` is a top-level `nohup ...` or `setsid ...` service launch.
	const innerTokens = tokens.slice(0, lastIdx);
	const segments = splitSegments(innerTokens);
	if (segments.length === 1) {
		const seg = segments[0]!;
		if (!seg.inSubshell && !seg.startsWithCompound) {
			const cmdWords = stripEnvAssignments(seg.words);
			const head = cmdWords[0];
			if (head !== undefined && !head.quoted && (head.value === "nohup" || head.value === "setsid") && cmdWords.length > 1) {
				// Strip flag-free `nohup`/`setsid` so bash-runner owns detached+file-stdio directly.
				const nextWord = cmdWords[1]!;
				const hasFlags = nextWord.value.startsWith("-");
				if (!hasFlags) {
					const afterHead = innerRaw.slice(head.end).trimStart();
					const beforeHead = innerRaw.slice(0, head.start);
					const cleanInner = `${beforeHead}${afterHead}`.trim();
					if (cleanInner.length > 0) {
						return {
							kind: "service",
							command: cleanInner,
							originalCommand: command,
							autoDetected: true,
						};
					}
				}
				return {
					kind: "service",
					command: innerRaw,
					originalCommand: command,
					autoDetected: true,
				};
			}
		}
	}

	return {
		kind: "background",
		command: innerRaw,
		originalCommand: command,
		autoDetected: true,
	};
}
