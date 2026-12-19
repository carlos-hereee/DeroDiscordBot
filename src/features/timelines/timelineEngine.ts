import type { Client } from "discord.js";
import { v4 } from "uuid";
import { eventStore } from "@db/stores/eventStore.js";
import { timelineStore } from "@db/stores/timelineStore.js";
import { refreshSchedule } from "@features/schedule/ScheduleBoard.js";
import { WEEK_HOURS } from "@features/events/occurrenceCalculator.js";
import type { ITimeline, ITimelineRun, TimelineRunState } from "./timeline.types.js";

// ── timelineEngine ──
// What:  starts and stops a timeline (2026-12 item 497). A start makes one event per entry
//        through eventStore, the bot's one event writer, so the existing ReminderScheduler
//        fires them and archives them at the end; there is no second scheduler. A run row
//        records the events a start made, so a stop or the next start retires exactly those.
// Who:   api/routes/timelines.routes.ts and /events kvk-season (kvkSeasonSubcommand.ts).
// Does NOT: validate bodies (timelineValidation.ts does), answer Discord interactions or
//        write the admin log; callers do both.

const MINUTE_MS = 60 * 1000;
// Mongo's duplicate key error code: the partial unique index on a running run refused a second one.
const DUPLICATE_KEY_CODE = 11000;

/** A start that failed after its events were rolled back. The run is stored as failed. */
export class TimelineStartFailedError extends Error {
	constructor(timelineId: string, cause: unknown) {
		super(`Timeline ${timelineId} start failed and was rolled back`, { cause });
		this.name = "TimelineStartFailedError";
	}
}

/** Another start of the same timeline won a race; this start's events were rolled back. */
export class TimelineRunningError extends Error {
	constructor(timelineId: string) {
		super(`Timeline ${timelineId} already has a running start`);
		this.name = "TimelineRunningError";
	}
}

/** The event create input eventStore.create takes, as the engine builds it. */
export type TimelineEventInput = Parameters<typeof eventStore.create>[0];

export interface StartTimelineInput {
	guildId: string;
	timeline: ITimeline;
	anchors: Record<string, Date>;
	endsAt: Date | null;
	// /events kvk-season's customized checklist: one list applied to every event, in order.
	prepStepsOverride?: readonly string[];
	// When given, the schedule board is refreshed after the start, fire and forget.
	client?: Client;
}

export interface StopTimelineInput {
	guildId: string;
	timelineId: string;
	client?: Client;
}

/** How a run reads now: a running run whose end has passed reads as ended, so it can be deleted or started again. */
export function runStateOf(run: Pick<ITimelineRun, "status" | "endsAt">, now: Date = new Date()): TimelineRunState {
	if (run.status === "running" && run.endsAt && new Date(run.endsAt).getTime() <= now.getTime()) return "ended";
	return run.status;
}

/**
 * The events one start makes, in entry order. A zone is written only on an entry that repeats
 * weekly, the rule the dashboard's own create form follows, because occurrenceCalculator reads
 * a zone only at 168 hours and the KvK events have always been stored with none (AFK decision,
 * 2026-12 item 497). The timezone key is left out entirely otherwise, as before timelines.
 */
export function buildTimelineEvents(input: Pick<StartTimelineInput, "guildId" | "timeline" | "anchors" | "endsAt" | "prepStepsOverride">): TimelineEventInput[] {
	const { guildId, timeline, anchors, endsAt, prepStepsOverride } = input;
	return timeline.entries.map((entry) => {
		const firstOccurrence = new Date(anchors[entry.anchorKey].getTime() + entry.offsetMinutes * MINUTE_MS);
		const zone = entry.intervalHours === WEEK_HOURS && timeline.timezone ? { timezone: timeline.timezone } : {};
		return {
			name: entry.name,
			description: entry.description,
			type: entry.type,
			intervalHours: entry.intervalHours,
			firstOccurrence,
			seasonEnd: endsAt,
			reminderOffsets: [...entry.reminderOffsets],
			guildId,
			prepSteps: prepStepsFor(entry.prepSteps, prepStepsOverride),
			active: true,
			...zone,
		};
	});
}

// Each event keeps its own copy of the steps with fresh ids, so a later edit of the timeline
// never changes what a running event's reminders list (D3).
function prepStepsFor(templates: ITimeline["entries"][number]["prepSteps"], override?: readonly string[]) {
	if (override && override.length > 0) return override.map((label, index) => ({ id: v4(), label, order: index + 1 }));
	return templates.map((step) => ({ id: v4(), label: step.label, order: step.order }));
}

/**
 * Start a timeline. The new events are made FIRST, so a start that fails leaves the last start
 * running exactly as it was; only once every new event exists is the last run marked stopped,
 * the new run stored, and the last run's events retired, so a second start replaces rather than
 * doubles (D3). On any failure the events this start made are retired and the run is stored as
 * failed; a lost race against another start rolls back the same way.
 */
export async function startTimeline(input: StartTimelineInput): Promise<ITimelineRun> {
	const { guildId, timeline, client } = input;
	// The guild is the security boundary (invariant 2): a timeline read for another guild is never started here.
	if (timeline.guildId !== guildId) throw new Error(`Timeline ${timeline.timelineId} does not belong to guild ${guildId}`);

	const run: ITimelineRun = { runId: v4(), timelineId: timeline.timelineId, guildId, anchors: input.anchors, eventIds: [], endsAt: input.endsAt, status: "running", startedAt: new Date(), stoppedAt: null };

	// ① make every event; a failure rolls back what this start made and leaves the last start alone.
	try {
		for (const event of buildTimelineEvents(input)) {
			const created = await eventStore.create(event);
			run.eventIds.push(created.eventId);
		}
	} catch (error) {
		await rollBack(run);
		throw new TimelineStartFailedError(timeline.timelineId, error);
	}

	// ② free the running slot (the partial unique index allows one running run), then store the new run.
	const previous = await timelineStore.findRunningRun(guildId, timeline.timelineId);
	if (previous) await timelineStore.markRunStopped(guildId, previous.runId, new Date());
	let stored: ITimelineRun;
	try {
		stored = await timelineStore.insertRun(run);
	} catch (error) {
		await rollBack(run);
		// A duplicate key means another start won the race; that start retires the previous run's
		// events itself. Any other failure gives the previous run its slot back, best effort.
		if (isDuplicateKeyError(error)) throw new TimelineRunningError(timeline.timelineId);
		if (previous) await timelineStore.reopenRun(guildId, previous.runId).catch((reopenError) => console.warn(`[timelines] could not reopen run ${previous.runId}`, reopenError));
		throw new TimelineStartFailedError(timeline.timelineId, error);
	}

	// ③ retire the previous start's events now the new set is live.
	if (previous) await retireEvents(guildId, previous.eventIds);
	if (client) kickScheduleRefresh(client, guildId);
	return stored;
}

/**
 * Stop a timeline's running start: retire its events and store it stopped. Null when nothing is
 * running, an ended run included: the reminder scheduler already archived its events at the end,
 * and its row stays as the record of a start that ran its course.
 */
export async function stopTimeline(input: StopTimelineInput): Promise<ITimelineRun | null> {
	const running = await timelineStore.findRunningRun(input.guildId, input.timelineId);
	if (!running || runStateOf(running) === "ended") return null;
	// The run is ALWAYS stored as stopped, even when some deletes failed: an event already retired
	// from the dashboard can make the remote store throw, and a run left running could then never
	// be deleted (2026-12 item 497 grade finding).
	await retireEvents(input.guildId, running.eventIds);
	const stoppedAt = new Date();
	await timelineStore.markRunStopped(input.guildId, running.runId, stoppedAt);
	if (input.client) kickScheduleRefresh(input.client, input.guildId);
	return { ...running, status: "stopped", stoppedAt };
}

// ── helpers ──

// Best effort, one event at a time, the same pattern as the KvK legacy sweep: a stale event
// is less harmful than a stop that never finishes.
async function retireEvents(guildId: string, eventIds: readonly string[]): Promise<void> {
	for (const eventId of eventIds) {
		try {
			await eventStore.deleteInGuild(eventId, guildId);
		} catch (error) {
			console.warn(`[timelines] could not retire event ${eventId} in guild ${guildId}, left as it is`, error);
		}
	}
}

// Retire every event a failed start made and keep the run as failed history. A failure to store
// that history must not hide the error that caused the rollback.
async function rollBack(run: ITimelineRun): Promise<void> {
	await retireEvents(run.guildId, run.eventIds);
	try {
		await timelineStore.insertRun({ ...run, status: "failed", stoppedAt: new Date() });
	} catch (error) {
		console.warn(`[timelines] could not store failed run ${run.runId} for timeline ${run.timelineId}`, error);
	}
}

function isDuplicateKeyError(error: unknown): boolean {
	return typeof error === "object" && error !== null && (error as { code?: unknown }).code === DUPLICATE_KEY_CODE;
}

// Fire and forget after the primary write (house rule 7): the board converges on the hourly tick anyway.
function kickScheduleRefresh(client: Client, guildId: string): void {
	refreshSchedule(client, guildId).catch((error) => console.error(`[timelines] schedule board refresh failed for guild ${guildId}`, error));
}
