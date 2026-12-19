import type { TPrepStepTemplate } from "@features/events/event.types.js";

// ── timeline types (2026-12 item 497) ──
// What:  the shapes of a timeline (a server's list of events started together from a few
//        named dates) and of one start of it (a run).
// Who:   the Timeline and TimelineRun models, timelineStore, timelineValidation,
//        timelineEngine, the KvK preset and the dashboard routes.

export const TIMELINE_ANCHOR_KINDS = ["dateTime", "date"] as const;
/** Whether the dashboard asks for a date and a time, or a date only, for this anchor. */
export type TimelineAnchorKind = (typeof TIMELINE_ANCHOR_KINDS)[number];

export const TIMELINE_ENTRY_TYPES = ["recurring", "one-time"] as const;
export type TimelineEntryType = (typeof TIMELINE_ENTRY_TYPES)[number];

export const TIMELINE_RUN_STATUSES = ["running", "stopped", "failed"] as const;
/** What a run row stores. "ended" is never stored: it is read from a running run whose end has passed. */
export type TimelineRunStatus = (typeof TIMELINE_RUN_STATUSES)[number];

/** How a run reads to the dashboard at a given moment. */
export type TimelineRunState = TimelineRunStatus | "ended";

/** One named start date. Every entry and the end count from one anchor. */
export interface TimelineAnchor {
	key: string;
	label: string;
	kind: TimelineAnchorKind;
}

/** One event the timeline makes on each start. */
export interface TimelineEntry {
	entryId: string;
	name: string;
	description: string;
	anchorKey: string;
	// Minutes after the anchor's value that the event's first occurrence falls.
	offsetMinutes: number;
	type: TimelineEntryType;
	// 0 for a one time entry.
	intervalHours: number;
	reminderOffsets: number[];
	prepSteps: TPrepStepTemplate[];
}

/** When every event of a run is archived: an anchor plus an offset. */
export interface TimelineEnd {
	anchorKey: string;
	offsetMinutes: number;
}

/** What a timeline body carries, before the guild and the ids are added. */
export interface TimelineDraft {
	name: string;
	description: string;
	timezone: string | null;
	anchors: TimelineAnchor[];
	entries: TimelineEntry[];
	end: TimelineEnd | null;
}

export interface ITimeline extends TimelineDraft {
	timelineId: string;
	guildId: string;
	// Set when the timeline was copied from a built in preset; such a copy keeps its anchor set.
	presetKey: string | null;
	createdAt?: Date;
	updatedAt?: Date;
}

export interface ITimelineRun {
	runId: string;
	timelineId: string;
	guildId: string;
	// The value each anchor took for this start, by anchor key.
	anchors: Record<string, Date>;
	// The events this start made, so a stop or the next start retires exactly these.
	eventIds: string[];
	endsAt: Date | null;
	status: TimelineRunStatus;
	startedAt: Date;
	stoppedAt: Date | null;
}
