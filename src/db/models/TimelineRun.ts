// src/db/models/TimelineRun.ts
import mongoose from "mongoose";
import { TIMELINE_RUN_STATUSES, type ITimelineRun } from "@features/timelines/timeline.types.js";

// ── TimelineRun ──
// What:  one start of a timeline (2026-12 item 497): the value each anchor took, the events
//        it made, when it ends and whether it is still running.
// Who:   timelineStore only, written by features/timelines/timelineEngine.ts.
// Where: guild scoped (invariant 2). A run past its endsAt stays "running" in the row and is
//        read as ended; no job rewrites it, because the reminder scheduler already archives
//        its events at the end.

const timelineRunSchema = new mongoose.Schema<ITimelineRun>(
	{
		runId: { type: String, required: true },
		timelineId: { type: String, required: true },
		guildId: { type: String, required: true },
		anchors: { type: Map, of: Date, required: true },
		eventIds: { type: [String], default: [] },
		endsAt: { type: Date, default: null },
		status: { type: String, enum: TIMELINE_RUN_STATUSES, required: true },
		startedAt: { type: Date, required: true },
		stoppedAt: { type: Date, default: null },
	},
	{ timestamps: true }
);

// ⚠️ REQUIRED: one running run per timeline. Two starts racing both pass the engine's read,
// and this index refuses the second insert, which the engine turns into a rolled back start
// (409 TIMELINE_RUNNING). PARTIAL, so stopped and failed runs pile up as history.
timelineRunSchema.index({ timelineId: 1 }, { unique: true, partialFilterExpression: { status: "running" } });
// The dashboard list reads a server's runs newest first.
timelineRunSchema.index({ guildId: 1, startedAt: -1 });

export const TimelineRun = mongoose.model<ITimelineRun>("TimelineRun", timelineRunSchema);
