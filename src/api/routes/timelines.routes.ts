import { Router, type Request, type Response } from "express";
import type { Client } from "discord.js";
import { v4 } from "uuid";
import { BOT_CONSTANTS } from "@base/constants/BOT_CONSTANTS.js";
import { guildConfigStore } from "@db/stores/guildConfigStore.js";
import { timelineStore } from "@db/stores/timelineStore.js";
import { adminLog } from "@features/setup/adminLog.js";
import { setupCopy } from "@features/setup/setupCopy.js";
import { copyPresetIntoGuild, isPresetKey, listPresets } from "@features/timelines/presets/index.js";
import { runStateOf, startTimeline, stopTimeline, TimelineRunningError } from "@features/timelines/timelineEngine.js";
import { parseStartBody, parseTimelineDraft, type TimelineProblem } from "@features/timelines/timelineValidation.js";
import type { ITimeline, ITimelineRun } from "@features/timelines/timeline.types.js";
import { requireGuildId } from "../middleware/requireGuildId.js";
import { strictBody } from "../utils/bodyGuards.js";
import { isDuplicateKeyError } from "@utils/mongoErrors.js";

// ── /api/timelines ──────────────────────────────────────────────────────────
// What:  the dashboard's Timelines section on the Events page (2026-12 item 497): list a
//        server's timelines with the built in presets and each one's latest start, create one
//        (or copy a preset), edit, delete, start and stop.
// Who:   the Company Uno dashboard through the plugin proxy, for rok-commander and
//        general-events alike. Mounted behind verifySignature in server.ts. The proxy lists
//        `timelines` only in ROK_BOT_PATH_PREFIXES, never as a public read, and every non GET
//        needs bot.write there, so this router trusts its caller as an admin of the guild.
// Where: guild scoping is a SECURITY BOUNDARY (invariant 2). The guild comes only from the
//        signed ?guildId=, every store call is keyed by it, and another guild's timeline
//        answers 404, never 403.
// Does NOT: make events itself; features/timelines/timelineEngine.ts is the one path.

type TimelineParams = { timelineId: string };

const PRESET_COPY_KEYS = ["presetKey"] as const;

/** A refusal's answer: the code the client maps to its message, and the field it marks when one is named. */
function refuse(res: Response, status: number, code: string, field?: string): void {
	res.status(status).json({ error: code, code, ...(field ? { field } : {}) });
}

function refuseInvalid(res: Response, problem: TimelineProblem): void {
	refuse(res, 400, "TIMELINE_INVALID", problem.field);
}

/** A run as the dashboard reads it: its state now, its end and how many events it made. */
function runSummary(run: ITimelineRun) {
	return {
		runId: run.runId,
		timelineId: run.timelineId,
		state: runStateOf(run),
		anchors: run.anchors,
		endsAt: run.endsAt,
		startedAt: run.startedAt,
		stoppedAt: run.stoppedAt,
		eventCount: run.eventIds.length,
	};
}

/**
 * The run each timeline shows: its running run whenever one exists, else its newest. A failed
 * or lost start is stored newer than the run it left running, and a list that showed it would
 * offer Start failed with no Stop while Delete answers 409 (2026-12 item 497 review fix).
 * Running runs come from their own read, so old runs filling the recent read never push a
 * running run out of the answer.
 */
export function latestRunPerTimeline(running: readonly ITimelineRun[], recent: readonly ITimelineRun[]): ReturnType<typeof runSummary>[] {
	const shown = new Map<string, ITimelineRun>();
	for (const run of running) shown.set(run.timelineId, run);
	// `recent` is newest first, so the first run seen for a timeline is its newest.
	for (const run of recent) if (!shown.has(run.timelineId)) shown.set(run.timelineId, run);
	return [...shown.values()].map(runSummary);
}

async function findOr404(res: Response, guildId: string, timelineId: string): Promise<ITimeline | null> {
	const timeline = await timelineStore.findById(guildId, timelineId);
	if (!timeline) refuse(res, 404, "TIMELINE_NOT_FOUND");
	return timeline;
}

// A running run whose end passed reads as ended: deletable and startable again (2026-12 item 497 grade finding).
async function isRunning(guildId: string, timelineId: string): Promise<boolean> {
	const run = await timelineStore.findRunningRun(guildId, timelineId);
	return run !== null && runStateOf(run) === "running";
}

export function createTimelinesRouter(client: Client): Router {
	const router = Router();
	const logEdit = (guildId: string, kind: "event.create" | "event.update" | "event.delete", subject: string, detail: string) =>
		adminLog.emit({ guild: { id: guildId, client }, kind, actor: { source: "dashboard" }, payload: { subject, detail } });

	// GET /api/timelines?guildId=..., the section's whole read in one answer.
	router.get("/", async (req: Request, res: Response) => {
		const guildId = requireGuildId(req, res);
		if (guildId === null) return;
		const [timelines, running, recent] = await Promise.all([
			timelineStore.listForGuild(guildId),
			timelineStore.listRunningRunsForGuild(guildId),
			timelineStore.listRunsForGuild(guildId, BOT_CONSTANTS.TIMELINES.RUNS_READ_MAX),
		]);
		res.json({ data: { timelines, presets: listPresets(), runs: latestRunPerTimeline(running, recent) } });
	});

	// POST /api/timelines?guildId=..., a new timeline from a draft, or { presetKey } to copy a built in preset.
	router.post("/", async (req: Request, res: Response) => {
		const guildId = requireGuildId(req, res);
		if (guildId === null) return;
		if ((await timelineStore.countForGuild(guildId)) >= BOT_CONSTANTS.TIMELINES.MAX_PER_GUILD) return refuse(res, 409, "TIMELINE_LIMIT");
		const copy = strictBody(req.body, PRESET_COPY_KEYS);
		if (copy && "presetKey" in copy) {
			if (!isPresetKey(copy.presetKey)) return refuse(res, 400, "TIMELINE_INVALID", "presetKey");
			// One copy per preset per server, so /events kvk-season always knows which one to start.
			if (await timelineStore.findByPreset(guildId, copy.presetKey)) return refuse(res, 409, "TIMELINE_PRESET_COPIED");
			let created: ITimeline;
			try {
				created = await copyPresetIntoGuild(guildId, copy.presetKey);
			} catch (error) {
				// Two copies at once: the one copy per preset index refused this one.
				if (isDuplicateKeyError(error)) return refuse(res, 409, "TIMELINE_PRESET_COPIED");
				throw error;
			}
			logEdit(guildId, "event.create", created.name, setupCopy.adminLog.created);
			res.status(201).json({ data: created });
			return;
		}
		const draft = parseTimelineDraft(req.body, { lockedAnchors: null });
		if (!draft.ok) return refuseInvalid(res, draft);
		const created = await timelineStore.insert({ ...draft.value, timelineId: v4(), guildId, presetKey: null });
		logEdit(guildId, "event.create", created.name, setupCopy.adminLog.created);
		res.status(201).json({ data: created });
	});

	// PATCH /api/timelines/:timelineId?guildId=..., replace the draft. Running events keep what they were made from (D3).
	router.patch("/:timelineId", async (req: Request<TimelineParams>, res: Response) => {
		const guildId = requireGuildId(req, res);
		if (guildId === null) return;
		const stored = await findOr404(res, guildId, req.params.timelineId);
		if (!stored) return;
		// A preset copy keeps its start dates, because /events kvk-season fills them by key.
		const draft = parseTimelineDraft(req.body, { lockedAnchors: stored.presetKey ? stored.anchors : null });
		if (!draft.ok) return refuseInvalid(res, draft);
		const updated = await timelineStore.update(guildId, stored.timelineId, draft.value);
		if (!updated) return refuse(res, 404, "TIMELINE_NOT_FOUND");
		logEdit(guildId, "event.update", updated.name, setupCopy.adminLog.updated);
		res.json({ data: updated });
	});

	// DELETE /api/timelines/:timelineId?guildId=..., refused while a start is running so no event outlives its run.
	router.delete("/:timelineId", async (req: Request<TimelineParams>, res: Response) => {
		const guildId = requireGuildId(req, res);
		if (guildId === null) return;
		const stored = await findOr404(res, guildId, req.params.timelineId);
		if (!stored) return;
		if (await isRunning(guildId, stored.timelineId)) return refuse(res, 409, "TIMELINE_RUNNING");
		await timelineStore.remove(guildId, stored.timelineId);
		// A start that slipped in between the check above and the delete still has live events: stop
		// it, which retires them, before its run history goes, so no event outlives its timeline.
		await stopTimeline({ guildId, timelineId: stored.timelineId, client });
		await timelineStore.removeRuns(guildId, stored.timelineId);
		logEdit(guildId, "event.delete", stored.name, setupCopy.adminLog.deleted);
		res.json({ data: { deleted: true } });
	});

	// POST /api/timelines/:timelineId/start?guildId=..., { anchors: { key: ISO string } }.
	router.post("/:timelineId/start", async (req: Request<TimelineParams>, res: Response) => {
		const guildId = requireGuildId(req, res);
		if (guildId === null) return;
		const stored = await findOr404(res, guildId, req.params.timelineId);
		if (!stored) return;
		// Reminders post in the announcements channel, so a server that never finished setup has nowhere to send them.
		const config = await guildConfigStore.findByGuildId(guildId);
		if (!config?.announcementsChannelId) return refuse(res, 409, "SETUP_REQUIRED");
		const values = parseStartBody(req.body, stored);
		if (!values.ok) return refuseInvalid(res, values);
		try {
			const run = await startTimeline({ guildId, timeline: stored, anchors: values.value.anchors, endsAt: values.value.endsAt, client });
			logEdit(guildId, "event.create", stored.name, setupCopy.adminLog.created);
			res.json({ data: runSummary(run) });
		} catch (error) {
			if (error instanceof TimelineRunningError) return refuse(res, 409, "TIMELINE_RUNNING");
			console.error(`[timelines] start of timeline ${stored.timelineId} failed in guild ${guildId}`, error);
			refuse(res, 500, "TIMELINE_START_FAILED");
		}
	});

	// POST /api/timelines/:timelineId/stop?guildId=..., retire the running start's events.
	router.post("/:timelineId/stop", async (req: Request<TimelineParams>, res: Response) => {
		const guildId = requireGuildId(req, res);
		if (guildId === null) return;
		const stored = await findOr404(res, guildId, req.params.timelineId);
		if (!stored) return;
		const run = await stopTimeline({ guildId, timelineId: stored.timelineId, client });
		if (!run) return refuse(res, 409, "TIMELINE_NOT_RUNNING");
		logEdit(guildId, "event.delete", stored.name, setupCopy.adminLog.deleted);
		res.json({ data: runSummary(run) });
	});

	return router;
}
