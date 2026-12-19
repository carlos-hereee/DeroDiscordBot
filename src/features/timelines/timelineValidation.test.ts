import { describe, it, expect } from "vitest";
import { BOT_CONSTANTS } from "@base/constants/BOT_CONSTANTS.js";
import { parseStartBody, parseTimelineDraft, type TimelineProblem } from "./timelineValidation.js";
import type { TimelineAnchor } from "./timeline.types.js";

// ── timelineValidation ──
// Every refusal a timeline body or a start body can hit, and the field each one names, since
// the dashboard marks that field (2026-12 item 497).

const DAY = 24 * 60;

function entry(overrides: Record<string, unknown> = {}) {
	return { name: "Raid", anchorKey: "start", offsetMinutes: 0, type: "one-time", reminderOffsets: [30, 15], ...overrides };
}

function draft(overrides: Record<string, unknown> = {}) {
	return {
		name: "Season",
		anchors: [{ key: "start", label: "Start", kind: "dateTime" }],
		entries: [entry()],
		...overrides,
	};
}

function fieldOf(result: ReturnType<typeof parseTimelineDraft> | ReturnType<typeof parseStartBody>): string {
	expect(result.ok).toBe(false);
	return (result as TimelineProblem).field;
}

const NO_LOCK = { lockedAnchors: null };

describe("parseTimelineDraft", () => {
	it("accepts a small timeline and fills the defaults", () => {
		const result = parseTimelineDraft(draft(), NO_LOCK);
		if (!result.ok) throw new Error(result.problem);
		expect(result.value.description).toBe("");
		expect(result.value.timezone).toBeNull();
		expect(result.value.end).toBeNull();
		expect(result.value.entries[0].intervalHours).toBe(0);
		expect(result.value.entries[0].entryId).toMatch(/.+/);
	});

	it("numbers prep steps in list order and keeps a sent entry id", () => {
		const result = parseTimelineDraft(draft({ entries: [entry({ entryId: "keep-me", prepSteps: [{ label: "B", order: 9 }, { label: "A" }] })] }), NO_LOCK);
		if (!result.ok) throw new Error(result.problem);
		expect(result.value.entries[0].entryId).toBe("keep-me");
		expect(result.value.entries[0].prepSteps).toEqual([{ label: "B", order: 1 }, { label: "A", order: 2 }]);
	});

	it.each([
		["an extra key", { extra: true }, "body"],
		["an empty name", { name: "  " }, "name"],
		["a long name", { name: "x".repeat(BOT_CONSTANTS.TIMELINES.NAME_MAX + 1) }, "name"],
		["an unknown zone", { timezone: "Mars/Olympus" }, "timezone"],
		["no anchors", { anchors: [] }, "anchors"],
		["a bad anchor key", { anchors: [{ key: "1x", label: "A", kind: "date" }] }, "anchors.0.key"],
		["a repeated anchor key", { anchors: [{ key: "a", label: "A", kind: "date" }, { key: "a", label: "B", kind: "date" }] }, "anchors.1.key"],
		["an anchor kind it does not know", { anchors: [{ key: "start", label: "A", kind: "week" }] }, "anchors.0.kind"],
		["no entries", { entries: [] }, "entries"],
		["too many entries", { entries: Array.from({ length: BOT_CONSTANTS.TIMELINES.MAX_ENTRIES + 1 }, () => entry()) }, "entries"],
		["an entry on an unknown anchor", { entries: [entry({ anchorKey: "other" })] }, "entries.0.anchorKey"],
		["a negative offset", { entries: [entry({ offsetMinutes: -1 })] }, "entries.0.offsetMinutes"],
		["an offset past a year", { entries: [entry({ offsetMinutes: BOT_CONSTANTS.TIMELINES.MAX_OFFSET_MINUTES + 1 })] }, "entries.0.offsetMinutes"],
		["a type it does not know", { entries: [entry({ type: "weekly" })] }, "entries.0.type"],
		["a recurring entry under the floor", { entries: [entry({ type: "recurring", intervalHours: 0.5 })] }, "entries.0.intervalHours"],
		["a recurring entry with no interval", { entries: [entry({ type: "recurring" })] }, "entries.0.intervalHours"],
		["no reminders", { entries: [entry({ reminderOffsets: [] })] }, "entries.0.reminderOffsets"],
		["a fractional reminder", { entries: [entry({ reminderOffsets: [1.5] })] }, "entries.0.reminderOffsets"],
		["an empty prep step", { entries: [entry({ prepSteps: [{ label: "" }] })] }, "entries.0.prepSteps.0"],
		["an end on an unknown anchor", { end: { anchorKey: "other", offsetMinutes: 0 } }, "end.anchorKey"],
	])("refuses %s", (_label, overrides, field) => {
		expect(fieldOf(parseTimelineDraft(draft(overrides), NO_LOCK))).toBe(field);
	});

	describe("a copied preset's start dates", () => {
		const locked: TimelineAnchor[] = [
			{ key: "start", label: "Start", kind: "dateTime" },
			{ key: "finish", label: "Finish", kind: "date" },
		];
		const anchors = [
			{ key: "finish", label: "Last day", kind: "dateTime" },
			{ key: "start", label: "First day", kind: "date" },
		];

		it("may be relabelled, keeping their keys, kinds and order", () => {
			const result = parseTimelineDraft(draft({ anchors }), { lockedAnchors: locked });
			if (!result.ok) throw new Error(result.problem);
			expect(result.value.anchors).toEqual([
				{ key: "start", label: "First day", kind: "dateTime" },
				{ key: "finish", label: "Last day", kind: "date" },
			]);
		});

		it.each([
			["removed", [anchors[1]]],
			["rekeyed", [anchors[1], { ...anchors[0], key: "other" }]],
			["added to", [...anchors, { key: "extra", label: "X", kind: "date" }]],
		])("may not be %s", (_label, sent) => {
			expect(fieldOf(parseTimelineDraft(draft({ anchors: sent }), { lockedAnchors: locked }))).toBe("anchors");
		});
	});
});

describe("parseStartBody", () => {
	const timeline = {
		anchors: [
			{ key: "start", label: "Start", kind: "dateTime" as const },
			{ key: "late", label: "Late", kind: "dateTime" as const },
			{ key: "unused", label: "Unused", kind: "date" as const },
		],
		entries: [
			{ entryId: "a", name: "A", description: "", anchorKey: "start", offsetMinutes: 0, type: "one-time" as const, intervalHours: 0, reminderOffsets: [15], prepSteps: [] },
			{ entryId: "b", name: "B", description: "", anchorKey: "late", offsetMinutes: 40 * DAY, type: "one-time" as const, intervalHours: 0, reminderOffsets: [15], prepSteps: [] },
		],
		end: { anchorKey: "start", offsetMinutes: 30 * DAY },
	};

	it("fills every used anchor and works out the end", () => {
		const result = parseStartBody({ anchors: { start: "2027-01-01T00:00:00.000Z", late: "2027-01-02T00:00:00.000Z" } }, timeline);
		if (!result.ok) throw new Error(result.problem);
		expect(result.value.endsAt?.toISOString()).toBe("2027-01-31T00:00:00.000Z");
		expect(Object.keys(result.value.anchors).sort()).toEqual(["late", "start"]);
	});

	it("still starts when a derived event lands after the end, as /events kvk-season always did", () => {
		// "late" plus 40 days is past the end, but the anchor itself is before it.
		expect(parseStartBody({ anchors: { start: "2027-01-01T00:00:00.000Z", late: "2027-01-02T00:00:00.000Z" } }, timeline).ok).toBe(true);
	});

	it("refuses an anchor an event uses that falls at or after the end", () => {
		expect(fieldOf(parseStartBody({ anchors: { start: "2027-01-01T00:00:00.000Z", late: "2027-01-31T00:00:00.000Z" } }, timeline))).toBe("anchors.late");
	});

	it("refuses a missing or unreadable anchor value", () => {
		expect(fieldOf(parseStartBody({ anchors: { start: "2027-01-01T00:00:00.000Z" } }, timeline))).toBe("anchors.late");
		expect(fieldOf(parseStartBody({ anchors: { start: "soon", late: "2027-01-02T00:00:00.000Z" } }, timeline))).toBe("anchors.start");
	});

	it("refuses an anchor the timeline does not have, and a body with other keys", () => {
		expect(fieldOf(parseStartBody({ anchors: { start: "2027-01-01T00:00:00.000Z", late: "2027-01-02T00:00:00.000Z", ghost: "2027-01-03T00:00:00.000Z" } }, timeline))).toBe("anchors");
		expect(fieldOf(parseStartBody({ anchors: {}, guildId: "other" }, timeline))).toBe("anchors");
	});
});
