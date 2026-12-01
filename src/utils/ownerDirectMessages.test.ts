import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { OWNER_DM_KINDS } from "./directMessage.js";

// ── the server owner DM guard (2026-11 item 369) ────────────────────────────
// What:  reads every source file under src and fails on any way of DMing a SERVER OWNER
//        except utils/directMessage.ts sendOwnerDirectMessage, and holds every call of that
//        gate to INVENTORY below: the file, the named function it sits in and its kind.
// Why:   the owner's rule is that Dero DMs a server owner only for the install welcome, a
//        pairing code and an auto leave; everything else posts in 🔒inner-sanctum. A quiet
//        `guild.fetchOwner()` and `owner.send` anywhere would break that rule with nothing
//        failing, so a new owner DM fails here until it goes through the gate and is listed.
// How:   matched by file, enclosing function and the kind, never a line number, which moves
//        with every edit above it. The file walk and the enclosing function reader follow
//        noticeSites.test.ts. A member DM (dueReminders.ts sendDirectMessage to a reminder's
//        member) names no owner id, so it passes with no entry.

const SOURCE_ROOT = join(__dirname, "..");
const DIRECT_MESSAGE_FILE = "src/utils/directMessage.ts";

/** Why each platform owner file may DM: the PLATFORM owner (CREATOR_DISCORD_ID), never a server owner. */
interface PlatformOwnerDmFile {
	file: string;
	why: string;
	/** How many platform owner sites the file holds, so a new one is a deliberate edit here. */
	sites: number;
}

// Plan item 369 constraint 1 keeps these out of scope: each DMs the platform owner through
// `client.users.fetch(creatorId)`, which is the one finding they may carry, with the
// digest's `owner.send` beside it.
const PLATFORM_OWNER_DM_FILES: readonly PlatformOwnerDmFile[] = [
	{ file: "src/features/renderer/renderAnalyticsDigest.ts", why: "the platform owner's Monday render analytics digest", sites: 2 },
	{ file: "src/features/observability/outageWatcher.ts", why: "tells the platform owner the server has been unreachable, and when it is back", sites: 1 },
	{ file: "src/features/reminders/serverHealthNotifier.ts", why: "tells the platform owner the reminder cron cannot reach the server, and when it recovers", sites: 2 },
];

/** The kinds a platform owner file may carry; a server owner DM is never one of them. */
const PLATFORM_OWNER_RULES = new Set<FindingRule>(["platform-owner-fetch", "owner-send"]);

interface OwnerDmEntry {
	file: string;
	/** The named function the call sits in. */
	within: string;
	kind: (typeof OWNER_DM_KINDS)[number];
}

const INVENTORY: readonly OwnerDmEntry[] = [
	{ file: "src/features/setup/installWelcome.ts", within: "sendInstallWelcome", kind: "install-welcome" },
	{ file: "src/features/setup/installWelcome.ts", within: "sendReinvitePairingCode", kind: "pairing-code" },
	{ file: "src/features/setup/autoLeave.ts", within: "sendAutoLeaveDirectMessage", kind: "auto-leave" },
];

type FindingRule = "fetch-owner" | "owner-fetch" | "owner-direct-message" | "platform-owner-fetch" | "owner-send";

/** One way of reaching an owner found in the source. */
interface Finding {
	file: string;
	within: string;
	line: number;
	rule: FindingRule;
	text: string;
}

/** One call of the owner DM gate found in the source. */
interface GateCall {
	file: string;
	within: string;
	line: number;
	kind: string | null;
}

// ── the source walk ───────────────────────────────────────────────────

// A top level function, const or class, and a method inside a class: what names a site's place.
const TOP_LEVEL = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*(\w+)|^(?:export\s+)?(?:const|let)\s+(\w+)\s*[=:]|^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+(\w+)/;
const CLASS_METHOD = /^(?:\t| {2}| {4})(?:(?:public|private|protected|static|async|override)\s+)*(\w+)\s*\(/;
const NOT_A_METHOD = new Set(["if", "for", "while", "switch", "return", "await", "catch", "constructor"]);

function sourceFiles(folder: string): string[] {
	return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
		const path = join(folder, entry.name);
		if (entry.isDirectory()) return sourceFiles(path);
		return entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : [];
	});
}

// The named function each line sits in (`Class.method` inside a class), by line index.
function enclosingNames(lines: readonly string[]): string[] {
	let topLevel = "(module)";
	let inClass = false;
	let method: string | null = null;
	return lines.map((raw) => {
		const opened = TOP_LEVEL.exec(raw);
		if (opened) {
			topLevel = opened[1] ?? opened[2] ?? opened[3] ?? topLevel;
			inClass = opened[3] !== undefined;
			method = null;
		} else if (inClass) {
			const named = CLASS_METHOD.exec(raw);
			if (named?.[1] && !NOT_A_METHOD.has(named[1])) method = named[1];
		}
		return method ? `${topLevel}.${method}` : topLevel;
	});
}

// The text from an opening parenthesis to its match, so a call spread over lines is read whole.
function callBody(source: string, openAt: number): string {
	let depth = 0;
	for (let index = openAt; index < source.length; index++) {
		if (source[index] === "(") depth++;
		else if (source[index] === ")" && --depth === 0) return source.slice(openAt, index + 1);
	}
	return source.slice(openAt);
}

/** Every match of `pattern` outside a comment, with its line index and its call's argument text. */
function callsOf(source: string, pattern: RegExp): Array<{ lineIndex: number; body: string; text: string }> {
	const lines = source.split("\n");
	const calls: Array<{ lineIndex: number; body: string; text: string }> = [];
	for (const match of source.matchAll(pattern)) {
		const lineIndex = source.slice(0, match.index).split("\n").length - 1;
		const line = lines[lineIndex] ?? "";
		const beforeMatch = line.slice(0, match.index - (source.lastIndexOf("\n", match.index - 1) + 1));
		const trimmed = line.trim();
		if (trimmed.startsWith("//") || trimmed.startsWith("*") || beforeMatch.includes("//")) continue;
		const body = callBody(source, match.index + match[0].length - 1);
		calls.push({ lineIndex, body, text: `${match[0]}${body.slice(1)}`.replace(/\s+/g, " ") });
	}
	return calls;
}

// ── the scans ─────────────────────────────────────────────────────────

const OWNER_ID = /owner_?id/i;
const PLATFORM_OWNER_ID = /\bcreatorId\b|CREATOR_DISCORD_ID/;

/** Every way of reaching an owner in one file, by rule. Pure, so the cases below can feed it made up sources. */
function scanFindings(file: string, rawSource: string): Finding[] {
	const source = rawSource.replace(/\r\n/g, "\n");
	const within = enclosingNames(source.split("\n"));
	const findings: Finding[] = [];
	const add = (rule: FindingRule, call: { lineIndex: number; text: string }) =>
		findings.push({ file, within: within[call.lineIndex] ?? "(module)", line: call.lineIndex + 1, rule, text: call.text });

	for (const call of callsOf(source, /\.fetchOwner\(/g)) add("fetch-owner", call);
	for (const call of callsOf(source, /\b(?:users|members)\.fetch\(/g)) {
		if (OWNER_ID.test(call.body)) add("owner-fetch", call);
		else if (PLATFORM_OWNER_ID.test(call.body)) add("platform-owner-fetch", call);
	}
	if (file !== DIRECT_MESSAGE_FILE) {
		for (const call of callsOf(source, /(?<![\w.])sendDirectMessage\(/g)) {
			if (OWNER_ID.test(call.body)) add("owner-direct-message", call);
		}
	}
	for (const call of callsOf(source, /\b\w*owner\w*\??\.send\(/gi)) add("owner-send", call);
	return findings;
}

/** Every call of the owner DM gate in one file, with the kind it names. */
function scanGateCalls(file: string, rawSource: string): GateCall[] {
	const source = rawSource.replace(/\r\n/g, "\n");
	const within = enclosingNames(source.split("\n"));
	return callsOf(source, /(?<![\w.])sendOwnerDirectMessage\(/g)
		.filter((call) => !(file === DIRECT_MESSAGE_FILE && /function\s+sendOwnerDirectMessage\(/.test(source.split("\n")[call.lineIndex] ?? "")))
		.map((call) => ({
			file,
			within: within[call.lineIndex] ?? "(module)",
			line: call.lineIndex + 1,
			kind: /^\(\s*[^,]+,\s*"([^"]+)"/.exec(call.body)?.[1] ?? null,
		}));
}

function readSource(): Array<{ file: string; source: string }> {
	return sourceFiles(SOURCE_ROOT).map((path) => ({ file: `src/${relative(SOURCE_ROOT, path).split(sep).join("/")}`, source: readFileSync(path, "utf8") }));
}

// ── the audit ─────────────────────────────────────────────────────────

const describeFinding = (finding: Finding): string => `${finding.file}:${finding.line} (${finding.within}) ${finding.rule}: ${finding.text}`;
const describeCall = (call: GateCall): string => `${call.file}:${call.line} (${call.within}) kind ${call.kind ?? "(not a string literal)"}`;

/** Everything wrong between the findings and the platform owner exclusion. */
function auditFindings(findings: readonly Finding[], exclusions: readonly PlatformOwnerDmFile[]) {
	const excluded = new Map(exclusions.map((entry) => [entry.file, entry]));
	return {
		forbidden: findings.filter((finding) => !excluded.has(finding.file) || !PLATFORM_OWNER_RULES.has(finding.rule)).map(describeFinding),
		miscounted: exclusions
			.map((entry) => ({ entry, found: findings.filter((finding) => finding.file === entry.file).length }))
			.filter(({ entry, found }) => found !== entry.sites)
			.map(({ entry, found }) => `${entry.file} expected ${entry.sites}, found ${found}`),
	};
}

/** Everything wrong between the gate calls found and INVENTORY. */
function auditGateCalls(calls: readonly GateCall[], inventory: readonly OwnerDmEntry[]) {
	const listed = (call: GateCall) => inventory.filter((entry) => entry.file === call.file && entry.within === call.within && entry.kind === call.kind);
	return {
		unlisted: calls.filter((call) => listed(call).length !== 1).map(describeCall),
		stale: inventory
			.filter((entry) => calls.filter((call) => call.file === entry.file && call.within === entry.within && call.kind === entry.kind).length !== 1)
			.map((entry) => `${entry.file} ${entry.within} "${entry.kind}"`),
	};
}

const sources = readSource();
const findings = sources.flatMap(({ file, source }) => scanFindings(file, source));
const gateCalls = sources.flatMap(({ file, source }) => scanGateCalls(file, source));

describe("the server owner DM guard", () => {
	it("reads the source tree at all", () => {
		expect(sources.length).toBeGreaterThan(100);
		expect(sources.some(({ file }) => file === DIRECT_MESSAGE_FILE)).toBe(true);
	});

	it("finds no way of DMing a server owner but the gate, and no platform owner DM outside its listed files", () => {
		expect(auditFindings(findings, PLATFORM_OWNER_DM_FILES).forbidden).toEqual([]);
	});

	it("counts every platform owner site exactly, so a new one is a deliberate edit here", () => {
		expect(auditFindings(findings, PLATFORM_OWNER_DM_FILES).miscounted).toEqual([]);
	});

	it("keeps the platform owner exclusion from rotting: every listed file still exists and says why", () => {
		for (const entry of PLATFORM_OWNER_DM_FILES) {
			expect(existsSync(join(SOURCE_ROOT, "..", entry.file)), entry.file).toBe(true);
			expect(entry.why.trim(), entry.file).not.toBe("");
		}
	});

	it("lists every owner DM gate call by file, function and kind, and no listed call is gone", () => {
		expect(auditGateCalls(gateCalls, INVENTORY)).toEqual({ unlisted: [], stale: [] });
	});

	it("allows exactly the three owner DM kinds, in their order", () => {
		expect([...OWNER_DM_KINDS]).toEqual(["install-welcome", "pairing-code", "auto-leave"]);
	});

	it("passes a member DM, such as a due reminder's, with no entry", () => {
		const dueReminders = sources.find(({ file }) => file === "src/features/reminders/dueReminders.ts");
		expect(dueReminders?.source).toContain("sendDirectMessage(context.client, userId");
		expect(scanFindings(dueReminders!.file, dueReminders!.source)).toEqual([]);
		expect(PLATFORM_OWNER_DM_FILES.map((entry) => entry.file)).not.toContain("src/features/reminders/dueReminders.ts");
	});
});

describe("the server owner DM guard's audit", () => {
	const FILE = "src/features/example/example.ts";

	it("fails on a fetchOwner call anywhere, and on the send that follows it", () => {
		const source = ["export async function greet(guild) {", "\tconst owner = await guild.fetchOwner();", "\tawait owner.send({ content: \"hi\" });", "}"].join("\n");
		const found = scanFindings(FILE, source);
		expect(found.map((finding) => [finding.rule, finding.within])).toEqual([
			["fetch-owner", "greet"],
			["owner-send", "greet"],
		]);
		expect(auditFindings(found, []).forbidden).toHaveLength(2);
	});

	it("fails on a user or member fetch of an owner id, across lines too", () => {
		const source = ["export async function ping(client, guild) {", "\tconst user = await client.users.fetch(", "\t\tguild.ownerId", "\t);", "\tawait guild.members.fetch(config.ownerId);", "}"].join("\n");
		expect(scanFindings(FILE, source).map((finding) => finding.rule)).toEqual(["owner-fetch", "owner-fetch"]);
	});

	it("fails on sendDirectMessage to an owner id outside directMessage.ts, and passes it inside", () => {
		const source = "export async function tell(guild) {\n\tawait sendDirectMessage(guild.client, guild.ownerId, { content: \"hi\" });\n}";
		expect(scanFindings(FILE, source).map((finding) => finding.rule)).toEqual(["owner-direct-message"]);
		expect(scanFindings(DIRECT_MESSAGE_FILE, source)).toEqual([]);
	});

	it("ignores a commented out call", () => {
		const source = "export function quiet(guild) {\n\t// await guild.fetchOwner();\n\treturn 1; // owner.send(x)\n}";
		expect(scanFindings(FILE, source)).toEqual([]);
	});

	it("fails on a platform owner DM in a file nobody listed, and on a server owner DM in a listed one", () => {
		const platform = scanFindings(FILE, "export async function page(client) {\n\tconst user = await client.users.fetch(creatorId);\n}");
		expect(auditFindings(platform, []).forbidden).toHaveLength(1);
		const listed = { file: FILE, why: "a made up platform owner file", sites: 1 };
		expect(auditFindings(platform, [listed])).toEqual({ forbidden: [], miscounted: [] });
		const serverOwner = scanFindings(FILE, "export async function page(guild) {\n\tawait guild.fetchOwner();\n}");
		expect(auditFindings(serverOwner, [listed]).forbidden).toHaveLength(1);
	});

	it("fails on a gate call nobody listed, on a listed call that is gone, and reads the kind", () => {
		const calls = scanGateCalls(FILE, "export async function nudge(guild) {\n\treturn sendOwnerDirectMessage(guild, \"pairing-code\", { content: \"x\" });\n}");
		expect(calls.map((call) => [call.within, call.kind])).toEqual([["nudge", "pairing-code"]]);
		expect(auditGateCalls(calls, []).unlisted).toHaveLength(1);
		expect(auditGateCalls([], [{ file: FILE, within: "nudge", kind: "pairing-code" }]).stale).toHaveLength(1);
		expect(auditGateCalls(calls, [{ file: FILE, within: "nudge", kind: "pairing-code" }])).toEqual({ unlisted: [], stale: [] });
	});
});
