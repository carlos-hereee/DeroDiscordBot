// src/db/models/Timeline.ts
import mongoose from "mongoose";
import { BOT_CONSTANTS } from "@base/constants/BOT_CONSTANTS.js";
import { TIMELINE_ANCHOR_KINDS, TIMELINE_ENTRY_TYPES, type ITimeline } from "@features/timelines/timeline.types.js";

// ── Timeline ──
// What:  one server's timeline (2026-12 item 497): its named start dates, the events it makes
//        on each start and its optional end. Starting it is features/timelines/timelineEngine.ts.
// Who:   timelineStore only. The dashboard routes and /events kvk-season write through it.
// Where: guild scoped like every row here (invariant 2), keyed by its own uuid.
// Does NOT: hold the events it made. A run (TimelineRun) records those, so the Event schema,
//        which the platform server mirrors under USE_REMOTE_EVENTS, gains no field (A1).

const limits = BOT_CONSTANTS.TIMELINES;

const anchorSchema = new mongoose.Schema(
	{
		key: { type: String, required: true },
		label: { type: String, required: true, maxlength: limits.ANCHOR_LABEL_MAX },
		kind: { type: String, enum: TIMELINE_ANCHOR_KINDS, required: true },
	},
	{ _id: false }
);

const prepStepSchema = new mongoose.Schema(
	{
		label: { type: String, required: true, maxlength: limits.PREP_STEP_LABEL_MAX },
		order: { type: Number, required: true },
	},
	{ _id: false }
);

const entrySchema = new mongoose.Schema(
	{
		entryId: { type: String, required: true },
		name: { type: String, required: true, maxlength: limits.ENTRY_NAME_MAX },
		description: { type: String, default: "", maxlength: limits.ENTRY_DESCRIPTION_MAX },
		anchorKey: { type: String, required: true },
		offsetMinutes: { type: Number, required: true, min: 0, max: limits.MAX_OFFSET_MINUTES },
		type: { type: String, enum: TIMELINE_ENTRY_TYPES, required: true },
		intervalHours: { type: Number, required: true, min: 0 },
		reminderOffsets: { type: [Number], default: [] },
		prepSteps: { type: [prepStepSchema], default: [] },
	},
	{ _id: false }
);

const endSchema = new mongoose.Schema(
	{
		anchorKey: { type: String, required: true },
		offsetMinutes: { type: Number, required: true, min: 0, max: limits.MAX_OFFSET_MINUTES },
	},
	{ _id: false }
);

const timelineSchema = new mongoose.Schema<ITimeline>(
	{
		timelineId: { type: String, required: true },
		guildId: { type: String, required: true },
		name: { type: String, required: true, minlength: 1, maxlength: limits.NAME_MAX },
		description: { type: String, default: "", maxlength: limits.DESCRIPTION_MAX },
		presetKey: { type: String, default: null },
		timezone: { type: String, default: null },
		anchors: { type: [anchorSchema], required: true },
		entries: { type: [entrySchema], required: true },
		end: { type: endSchema, default: null },
	},
	{ timestamps: true }
);

timelineSchema.index({ guildId: 1, timelineId: 1 }, { unique: true });
// ⚠️ REQUIRED: one copy of each built in preset per server, so two first runs of
// /events kvk-season at once cannot store two KvK copies whose starts never replace each
// other. Filtered on $type string, NOT $exists, because Mongo matches a stored null under
// $exists true and every server's own timelines (presetKey null) would collide.
timelineSchema.index({ guildId: 1, presetKey: 1 }, { unique: true, partialFilterExpression: { presetKey: { $type: "string" } } });

export const Timeline = mongoose.model<ITimeline>("Timeline", timelineSchema);
