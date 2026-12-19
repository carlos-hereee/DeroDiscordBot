import { BOT_CONSTANTS } from "@base/constants/BOT_CONSTANTS.js";

// ── eventSchedule ──
// What:  the one rule for whether an event's schedule may be stored (2026-10 item 280).
// Who:   api/routes/events.routes.ts (every dashboard create and edit) and
//        features/timelines/timelineValidation.ts (each event a timeline would make), so a
//        timeline can never store a schedule the events routes would refuse (2026-12 item 497).
// Why:   getUpcomingOccurrences walks forward one interval at a time, so a negative, NaN or
//        infinite interval, or an anchor that is no date, once froze the whole bot inside a
//        reminder tick.

/**
 * Why a write's schedule cannot be stored, or null when it can. `stored` is the event as
 * it stands for a PATCH, so a body naming only `type` is checked against the stored
 * interval. The recurring floor is checked only when the write touches type or interval,
 * so pausing an older event never fails on a value it was created with.
 */
export function scheduleProblem(body: Record<string, unknown>, stored?: { type?: unknown; intervalHours?: unknown }): string | null {
	if (body.intervalHours !== undefined && (typeof body.intervalHours !== "number" || !Number.isFinite(body.intervalHours) || body.intervalHours < 0)) {
		return "intervalHours must be a finite number of hours, 0 or more";
	}
	if (body.firstOccurrence !== undefined && Number.isNaN(new Date(body.firstOccurrence as string | number | Date).getTime())) {
		return "firstOccurrence is not a valid date";
	}
	if (body.type === undefined && body.intervalHours === undefined) return null;
	const type = body.type ?? stored?.type;
	const intervalHours = body.intervalHours ?? stored?.intervalHours;
	if (type === "recurring" && !(typeof intervalHours === "number" && intervalHours >= BOT_CONSTANTS.MIN_RECURRING_INTERVAL_HOURS)) {
		return `a recurring event repeats every ${BOT_CONSTANTS.MIN_RECURRING_INTERVAL_HOURS} hour or more`;
	}
	return null;
}
