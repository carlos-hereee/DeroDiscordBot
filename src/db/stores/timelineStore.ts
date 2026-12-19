import { Timeline } from "@db/models/Timeline.js";
import { TimelineRun } from "@db/models/TimelineRun.js";
import type { ITimeline, ITimelineRun, TimelineDraft } from "@features/timelines/timeline.types.js";

// ── timelineStore ──
// What:  every DB touch for Timeline and TimelineRun (2026-12 item 497). Thin on purpose:
//        features/timelines decides what a start, a stop or an edit may do. Every call takes
//        the guild, so no read or write can reach another server's timeline (invariant 2).
//        House store rules apply: no business logic, no tests (rule 6).

const LEAN_PROJECTION = "-_id -__v";

export const timelineStore = {
	async insert(timeline: ITimeline): Promise<ITimeline> {
		const created = await Timeline.create(timeline);
		return created.toObject();
	},

	async findById(guildId: string, timelineId: string): Promise<ITimeline | null> {
		return Timeline.findOne({ guildId, timelineId }).select(LEAN_PROJECTION).lean<ITimeline>();
	},

	/** The guild's copy of a built in preset, the oldest when there are several. */
	async findByPreset(guildId: string, presetKey: string): Promise<ITimeline | null> {
		return Timeline.findOne({ guildId, presetKey }).sort({ createdAt: 1 }).select(LEAN_PROJECTION).lean<ITimeline>();
	},

	async listForGuild(guildId: string): Promise<ITimeline[]> {
		return Timeline.find({ guildId }).sort({ createdAt: 1 }).select(LEAN_PROJECTION).lean<ITimeline[]>();
	},

	async countForGuild(guildId: string): Promise<number> {
		return Timeline.countDocuments({ guildId });
	},

	/** Replace the editable fields and hand back the row as it now stands, or null when it is gone. */
	async update(guildId: string, timelineId: string, draft: TimelineDraft): Promise<ITimeline | null> {
		return Timeline.findOneAndUpdate({ guildId, timelineId }, { $set: draft }, { new: true }).select(LEAN_PROJECTION).lean<ITimeline>();
	},

	/** Delete a timeline and its run history. True when there was a timeline to delete. */
	async remove(guildId: string, timelineId: string): Promise<boolean> {
		const result = await Timeline.deleteOne({ guildId, timelineId });
		await TimelineRun.deleteMany({ guildId, timelineId });
		return result.deletedCount > 0;
	},

	// ── runs ──

	/** Store a run. A second running run for one timeline throws Mongo's duplicate key error (11000). */
	async insertRun(run: ITimelineRun): Promise<ITimelineRun> {
		const created = await TimelineRun.create(run);
		return created.toObject({ flattenMaps: true });
	},

	async findRunningRun(guildId: string, timelineId: string): Promise<ITimelineRun | null> {
		return TimelineRun.findOne({ guildId, timelineId, status: "running" }).select(LEAN_PROJECTION).lean<ITimelineRun>();
	},

	/** A server's runs, newest first, at most `limit`. */
	async listRunsForGuild(guildId: string, limit: number): Promise<ITimelineRun[]> {
		return TimelineRun.find({ guildId }).sort({ startedAt: -1 }).limit(limit).select(LEAN_PROJECTION).lean<ITimelineRun[]>();
	},

	/** Mark a run stopped, whatever happened to its events. */
	async markRunStopped(guildId: string, runId: string, stoppedAt: Date): Promise<void> {
		await TimelineRun.updateOne({ guildId, runId }, { $set: { status: "stopped", stoppedAt } });
	},
};
