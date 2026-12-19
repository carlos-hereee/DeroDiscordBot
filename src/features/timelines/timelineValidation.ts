import { v4 } from "uuid";
import { BOT_CONSTANTS } from "@base/constants/BOT_CONSTANTS.js";
import { strictBody, type Body } from "@api/utils/bodyGuards.js";
import { scheduleProblem } from "@features/events/eventSchedule.js";
import { isValidTimezone } from "@utils/tzParser.js";
import type { TPrepStepTemplate } from "@features/events/event.types.js";
import {
	TIMELINE_ANCHOR_KINDS,
	TIMELINE_ENTRY_TYPES,
	type ITimeline,
	type TimelineAnchor,
	type TimelineAnchorKind,
	type TimelineDraft,
	type TimelineEnd,
	type TimelineEntry,
	type TimelineEntryType,
} from "./timeline.types.js";

// ── timelineValidation ──
// What:  the one check a timeline body and a start body pass before anything is stored or
//        started (2026-12 item 497). The bot has no zod, so these are hand written like
//        api/utils/bodyGuards.ts, and each refusal names the field the dashboard marks.
// Who:   api/routes/timelines.routes.ts and the timeline engine's callers.
// Does NOT: touch the database or Discord.

const limits = BOT_CONSTANTS.TIMELINES;
const MINUTE_MS = 60 * 1000;

const DRAFT_KEYS = ["name", "description", "timezone", "anchors", "entries", "end"] as const;
const ANCHOR_KEYS = ["key", "label", "kind"] as const;
const ENTRY_KEYS = ["entryId", "name", "description", "anchorKey", "offsetMinutes", "type", "intervalHours", "reminderOffsets", "prepSteps"] as const;
const PREP_STEP_KEYS = ["label", "order"] as const;
const END_KEYS = ["anchorKey", "offsetMinutes"] as const;
const START_KEYS = ["anchors"] as const;

/** A refusal: the field the dashboard marks (a dotted path such as entries.2.offsetMinutes) and why. */
export interface TimelineProblem {
	ok: false;
	field: string;
	problem: string;
}

export type Checked<T> = { ok: true; value: T } | TimelineProblem;

function refuse(field: string, problem: string): TimelineProblem {
	return { ok: false, field, problem };
}

/** Options for a draft check. A preset copy passes its stored anchors, which a body may relabel but never add, remove or rekey. */
export interface DraftOptions {
	lockedAnchors: readonly TimelineAnchor[] | null;
}

// ── field readers ──

function readText(value: unknown, max: number, required: boolean): string | null {
	if (value === undefined && !required) return "";
	if (typeof value !== "string") return null;
	const text = value.trim();
	if (required && text.length === 0) return null;
	return text.length <= max ? text : null;
}

function isWholeNumberInRange(value: unknown, min: number, max: number): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

// ── anchors ──

function readAnchors(raw: unknown, locked: readonly TimelineAnchor[] | null): Checked<TimelineAnchor[]> {
	if (!Array.isArray(raw) || raw.length === 0 || raw.length > limits.MAX_ANCHORS) {
		return refuse("anchors", `a timeline has 1 to ${limits.MAX_ANCHORS} start dates`);
	}
	const anchors: TimelineAnchor[] = [];
	const seen = new Set<string>();
	for (const [index, item] of raw.entries()) {
		const body = strictBody(item, ANCHOR_KEYS);
		if (!body) return refuse(`anchors.${index}`, "a start date is an object with key, label and kind");
		if (typeof body.key !== "string" || !limits.ANCHOR_KEY_PATTERN.test(body.key)) return refuse(`anchors.${index}.key`, "a start date key is a letter followed by letters or digits");
		if (seen.has(body.key)) return refuse(`anchors.${index}.key`, "two start dates share a key");
		seen.add(body.key);
		const label = readText(body.label, limits.ANCHOR_LABEL_MAX, true);
		if (label === null) return refuse(`anchors.${index}.label`, `a start date label is 1 to ${limits.ANCHOR_LABEL_MAX} characters`);
		if (!TIMELINE_ANCHOR_KINDS.includes(body.kind as TimelineAnchorKind)) return refuse(`anchors.${index}.kind`, "a start date is a date and time, or a date");
		anchors.push({ key: body.key, label, kind: body.kind as TimelineAnchorKind });
	}
	if (!locked) return { ok: true, value: anchors };
	return applyLockedAnchors(anchors, locked);
}

// A preset copy's anchors map to fixed inputs (/events kvk-season fills ruins, altar, kau and
// seasonEnd), so a copy keeps its keys and kinds and may only relabel them (2026-12 item 497).
function applyLockedAnchors(anchors: TimelineAnchor[], locked: readonly TimelineAnchor[]): Checked<TimelineAnchor[]> {
	const sameSet = anchors.length === locked.length && locked.every((stored) => anchors.some((anchor) => anchor.key === stored.key));
	if (!sameSet) return refuse("anchors", "a copied preset keeps its start dates; only their names can change");
	return {
		ok: true,
		value: locked.map((stored) => ({ ...stored, label: anchors.find((anchor) => anchor.key === stored.key)!.label })),
	};
}

// ── entries ──

function readPrepSteps(raw: unknown, path: string): Checked<TPrepStepTemplate[]> {
	if (raw === undefined) return { ok: true, value: [] };
	if (!Array.isArray(raw) || raw.length > limits.MAX_PREP_STEPS) return refuse(path, `an event has at most ${limits.MAX_PREP_STEPS} prep steps`);
	const steps: TPrepStepTemplate[] = [];
	for (const [index, item] of raw.entries()) {
		const body = strictBody(item, PREP_STEP_KEYS);
		const label = body ? readText(body.label, limits.PREP_STEP_LABEL_MAX, true) : null;
		if (label === null) return refuse(`${path}.${index}`, `a prep step is 1 to ${limits.PREP_STEP_LABEL_MAX} characters`);
		// The order is the list's own order, 1 based like the KvK defaults, whatever the body said.
		steps.push({ label, order: index + 1 });
	}
	return { ok: true, value: steps };
}

function readReminderOffsets(raw: unknown, path: string): Checked<number[]> {
	const max = limits.MAX_REMINDER_OFFSET_MINUTES;
	if (!Array.isArray(raw) || raw.length === 0 || raw.length > limits.MAX_REMINDER_OFFSETS) {
		return refuse(path, `an event has 1 to ${limits.MAX_REMINDER_OFFSETS} reminders`);
	}
	if (!raw.every((minutes) => isWholeNumberInRange(minutes, 0, max))) return refuse(path, `a reminder is a whole number of minutes from 0 to ${max}`);
	return { ok: true, value: [...(raw as number[])] };
}

function readInterval(body: Body, type: TimelineEntryType, path: string): Checked<number> {
	// A one time entry never repeats, whatever interval the body carried.
	if (type === "one-time") return { ok: true, value: 0 };
	const intervalHours = body.intervalHours;
	if (typeof intervalHours !== "number" || intervalHours > limits.MAX_INTERVAL_HOURS) {
		return refuse(`${path}.intervalHours`, `a repeating event repeats at most every ${limits.MAX_INTERVAL_HOURS} hours`);
	}
	const problem = scheduleProblem({ type, intervalHours });
	return problem ? refuse(`${path}.intervalHours`, problem) : { ok: true, value: intervalHours };
}

function readEntry(item: unknown, index: number, anchorKeys: ReadonlySet<string>): Checked<TimelineEntry> {
	const path = `entries.${index}`;
	const body = strictBody(item, ENTRY_KEYS);
	if (!body) return refuse(path, "an event is an object with the timeline event fields");
	const name = readText(body.name, limits.ENTRY_NAME_MAX, true);
	if (name === null) return refuse(`${path}.name`, `an event name is 1 to ${limits.ENTRY_NAME_MAX} characters`);
	const description = readText(body.description, limits.ENTRY_DESCRIPTION_MAX, false);
	if (description === null) return refuse(`${path}.description`, `an event description is at most ${limits.ENTRY_DESCRIPTION_MAX} characters`);
	if (typeof body.anchorKey !== "string" || !anchorKeys.has(body.anchorKey)) return refuse(`${path}.anchorKey`, "an event counts from one of the timeline's start dates");
	if (!isWholeNumberInRange(body.offsetMinutes, 0, limits.MAX_OFFSET_MINUTES)) return refuse(`${path}.offsetMinutes`, "an event starts 0 minutes to a year after its start date");
	if (!TIMELINE_ENTRY_TYPES.includes(body.type as TimelineEntryType)) return refuse(`${path}.type`, "an event repeats or happens once");
	const type = body.type as TimelineEntryType;
	const interval = readInterval(body, type, path);
	if (!interval.ok) return interval;
	const reminders = readReminderOffsets(body.reminderOffsets, `${path}.reminderOffsets`);
	if (!reminders.ok) return reminders;
	const prepSteps = readPrepSteps(body.prepSteps, `${path}.prepSteps`);
	if (!prepSteps.ok) return prepSteps;
	// The dashboard sends ids back so its rows keep their keys; anything else gets a new one.
	const entryId = typeof body.entryId === "string" && body.entryId.length > 0 && body.entryId.length <= limits.ENTRY_ID_MAX ? body.entryId : v4();
	return {
		ok: true,
		value: { entryId, name, description, anchorKey: body.anchorKey, offsetMinutes: body.offsetMinutes, type, intervalHours: interval.value, reminderOffsets: reminders.value, prepSteps: prepSteps.value },
	};
}

function readEntries(raw: unknown, anchorKeys: ReadonlySet<string>): Checked<TimelineEntry[]> {
	if (!Array.isArray(raw) || raw.length === 0 || raw.length > limits.MAX_ENTRIES) return refuse("entries", `a timeline has 1 to ${limits.MAX_ENTRIES} events`);
	const entries: TimelineEntry[] = [];
	for (const [index, item] of raw.entries()) {
		const entry = readEntry(item, index, anchorKeys);
		if (!entry.ok) return entry;
		entries.push(entry.value);
	}
	return { ok: true, value: entries };
}

function readEnd(raw: unknown, anchorKeys: ReadonlySet<string>): Checked<TimelineEnd | null> {
	if (raw === undefined || raw === null) return { ok: true, value: null };
	const body = strictBody(raw, END_KEYS);
	if (!body) return refuse("end", "an end is an object with anchorKey and offsetMinutes");
	if (typeof body.anchorKey !== "string" || !anchorKeys.has(body.anchorKey)) return refuse("end.anchorKey", "the end counts from one of the timeline's start dates");
	if (!isWholeNumberInRange(body.offsetMinutes, 0, limits.MAX_OFFSET_MINUTES)) return refuse("end.offsetMinutes", "the end falls 0 minutes to a year after its start date");
	return { ok: true, value: { anchorKey: body.anchorKey, offsetMinutes: body.offsetMinutes } };
}

/** Check a create or edit body and hand back the draft to store, or the first problem found. */
export function parseTimelineDraft(raw: unknown, options: DraftOptions): Checked<TimelineDraft> {
	const body = strictBody(raw, DRAFT_KEYS);
	if (!body) return refuse("body", "a timeline body holds only name, description, timezone, anchors, entries and end");
	const name = readText(body.name, limits.NAME_MAX, true);
	if (name === null) return refuse("name", `a timeline name is 1 to ${limits.NAME_MAX} characters`);
	const description = readText(body.description, limits.DESCRIPTION_MAX, false);
	if (description === null) return refuse("description", `a timeline description is at most ${limits.DESCRIPTION_MAX} characters`);
	const timezone = body.timezone ?? null;
	if (timezone !== null && (typeof timezone !== "string" || !isValidTimezone(timezone))) return refuse("timezone", "the time zone is not one the bot knows");
	const anchors = readAnchors(body.anchors, options.lockedAnchors);
	if (!anchors.ok) return anchors;
	const anchorKeys = new Set(anchors.value.map((anchor) => anchor.key));
	const entries = readEntries(body.entries, anchorKeys);
	if (!entries.ok) return entries;
	const end = readEnd(body.end, anchorKeys);
	if (!end.ok) return end;
	return { ok: true, value: { name, description, timezone, anchors: anchors.value, entries: entries.value, end: end.value } };
}

// ── start ──

/** The anchors a start must fill: every one an entry or the end counts from. */
export function usedAnchorKeys(timeline: Pick<ITimeline, "entries" | "end">): Set<string> {
	const keys = new Set(timeline.entries.map((entry) => entry.anchorKey));
	if (timeline.end) keys.add(timeline.end.anchorKey);
	return keys;
}

/** The moment a start with these anchor values ends, or null for a timeline with no end. */
export function endOf(timeline: Pick<ITimeline, "end">, anchors: Readonly<Record<string, Date>>): Date | null {
	if (!timeline.end) return null;
	return new Date(anchors[timeline.end.anchorKey].getTime() + timeline.end.offsetMinutes * MINUTE_MS);
}

export interface StartValues {
	anchors: Record<string, Date>;
	endsAt: Date | null;
}

/** Read a start body (`{ anchors: { key: ISO string } }`) against the timeline it starts. */
export function parseStartBody(raw: unknown, timeline: Pick<ITimeline, "anchors" | "entries" | "end">): Checked<StartValues> {
	const body = strictBody(raw, START_KEYS);
	const given = body ? strictBody(body.anchors, timeline.anchors.map((anchor) => anchor.key)) : null;
	if (!given) return refuse("anchors", "a start names a date for each of the timeline's start dates");
	const anchors: Record<string, Date> = {};
	for (const key of usedAnchorKeys(timeline)) {
		const value = given[key];
		const date = typeof value === "string" ? new Date(value) : null;
		if (!date || Number.isNaN(date.getTime())) return refuse(`anchors.${key}`, "this start date needs a date");
		anchors[key] = date;
	}
	return checkStartValues(timeline, anchors);
}

/**
 * Check filled anchor values against the timeline's end. A start is refused only when an
 * anchor an entry counts from falls at or after the end: exactly the range check
 * /events kvk-season made before timelines existed. An event derived from a valid anchor
 * that lands after the end is still made, as the KvK command always did, and the reminder
 * scheduler archives it at the end without firing (AFK decision, 2026-12 item 497).
 */
export function checkStartValues(timeline: Pick<ITimeline, "entries" | "end">, anchors: Record<string, Date>): Checked<StartValues> {
	const endsAt = endOf(timeline, anchors);
	if (endsAt) {
		for (const key of new Set(timeline.entries.map((entry) => entry.anchorKey))) {
			if (anchors[key].getTime() >= endsAt.getTime()) return refuse(`anchors.${key}`, "this start date falls at or after the end");
		}
	}
	for (const [index, entry] of timeline.entries.entries()) {
		const firstOccurrence = new Date(anchors[entry.anchorKey].getTime() + entry.offsetMinutes * MINUTE_MS);
		const problem = scheduleProblem({ type: entry.type, intervalHours: entry.intervalHours, firstOccurrence });
		if (problem) return refuse(`entries.${index}`, problem);
	}
	return { ok: true, value: { anchors, endsAt } };
}
