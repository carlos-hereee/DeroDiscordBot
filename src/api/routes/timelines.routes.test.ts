import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import express from "express";
import type { Client } from "discord.js";
import type { ITimeline, ITimelineRun, TimelineDraft } from "@features/timelines/timeline.types.js";
import { BOT_CONSTANTS } from "@base/constants/BOT_CONSTANTS.js";

// /api/timelines (2026-12 item 497), through the real Express chain, the real validation and
// the real timeline engine: every verb answers 400 without a guildId and 404 for another
// guild's timeline, the limit, running and setup refusals hold, and a start that fails mid
// loop rolls back. Only the stores, the schedule board and the admin log are faked.

const m = vi.hoisted(() => ({
	timelines: [] as Record<string, unknown>[],
	runs: [] as Record<string, unknown>[],
	created: [] as Record<string, unknown>[],
	deleted: [] as string[],
	config: { announcementsChannelId: "ann-1" } as { announcementsChannelId: string | null } | null,
	failCreateAt: 0,
	insertRunError: null as unknown,
}));

vi.mock("@db/stores/guildConfigStore.js", () => ({ guildConfigStore: { findByGuildId: async () => m.config } }));
vi.mock("@db/stores/eventStore.js", () => ({
	eventStore: {
		create: async (data: Record<string, unknown>) => {
			if (m.failCreateAt > 0 && m.created.length + 1 === m.failCreateAt) throw new Error("create refused");
			m.created.push(data);
			return { ...data, eventId: `ev${m.created.length}` };
		},
		deleteInGuild: async (eventId: string) => {
			m.deleted.push(eventId);
			return null;
		},
	},
}));
vi.mock("@db/stores/timelineStore.js", () => {
	const mine = (guildId: string, timelineId: string) => m.timelines.find((row) => row.guildId === guildId && row.timelineId === timelineId) ?? null;
	return {
		timelineStore: {
			insert: async (row: Record<string, unknown>) => (m.timelines.push({ ...row }), { ...row }),
			findById: async (guildId: string, timelineId: string) => mine(guildId, timelineId),
			findByPreset: async (guildId: string, presetKey: string) => m.timelines.find((row) => row.guildId === guildId && row.presetKey === presetKey) ?? null,
			listForGuild: async (guildId: string) => m.timelines.filter((row) => row.guildId === guildId),
			countForGuild: async (guildId: string) => m.timelines.filter((row) => row.guildId === guildId).length,
			update: async (guildId: string, timelineId: string, changes: TimelineDraft) => {
				const row = mine(guildId, timelineId);
				return row ? Object.assign(row, changes) : null;
			},
			remove: async (guildId: string, timelineId: string) => {
				const before = m.timelines.length;
				m.timelines = m.timelines.filter((row) => !(row.guildId === guildId && row.timelineId === timelineId));
				return m.timelines.length < before;
			},
			removeRuns: async (guildId: string, timelineId: string) => {
				m.runs = m.runs.filter((run) => !(run.guildId === guildId && run.timelineId === timelineId));
			},
			insertRun: async (run: Record<string, unknown>) => {
				if (run.status === "running" && m.insertRunError) throw m.insertRunError;
				m.runs.unshift({ ...run });
				return { ...run };
			},
			findRunningRun: async (guildId: string, timelineId: string) => m.runs.find((run) => run.guildId === guildId && run.timelineId === timelineId && run.status === "running") ?? null,
			listRunningRunsForGuild: async (guildId: string) => m.runs.filter((run) => run.guildId === guildId && run.status === "running"),
			listRunsForGuild: async (guildId: string, limit: number) => m.runs.filter((run) => run.guildId === guildId).slice(0, limit),
			markRunStopped: async (_guildId: string, runId: string, stoppedAt: Date) => {
				const run = m.runs.find((row) => row.runId === runId);
				if (run) Object.assign(run, { status: "stopped", stoppedAt });
			},
			reopenRun: async () => undefined,
		},
	};
});
vi.mock("@features/schedule/ScheduleBoard.js", () => ({ refreshSchedule: async () => undefined }));
vi.mock("@features/setup/adminLog.js", () => ({ adminLog: { emit: () => undefined, emitFor: () => undefined } }));

const { createTimelinesRouter } = await import("./timelines.routes.js");

const client = {} as Client;

function app() {
	const server = express();
	server.use(express.json());
	server.use("/api/timelines", createTimelinesRouter(client));
	return request(server);
}

const DAY = 24 * 60;

function draft(overrides: Record<string, unknown> = {}) {
	return {
		name: "Raid week",
		anchors: [{ key: "start", label: "Start", kind: "dateTime" }],
		entries: [
			{ name: "Raid", anchorKey: "start", offsetMinutes: 0, type: "recurring", intervalHours: 24, reminderOffsets: [30] },
			{ name: "Boss", anchorKey: "start", offsetMinutes: 2 * DAY, type: "one-time", reminderOffsets: [15] },
		],
		end: { anchorKey: "start", offsetMinutes: 7 * DAY },
		...overrides,
	};
}

function seed(guildId: string, timelineId: string, overrides: Partial<ITimeline> = {}): ITimeline {
	const row = {
		...(draft() as unknown as TimelineDraft),
		description: "",
		timezone: null,
		entries: [{ entryId: "e1", name: "Raid", description: "", anchorKey: "start", offsetMinutes: 0, type: "one-time", intervalHours: 0, reminderOffsets: [15], prepSteps: [] }],
		timelineId,
		guildId,
		presetKey: null,
		...overrides,
	} as ITimeline;
	m.timelines.push(row as unknown as Record<string, unknown>);
	return row;
}

function seedRun(guildId: string, timelineId: string, overrides: Partial<ITimelineRun> = {}): void {
	m.runs.unshift({ runId: `run-${m.runs.length}`, timelineId, guildId, anchors: {}, eventIds: ["old1"], endsAt: null, status: "running", startedAt: new Date(), stoppedAt: null, ...overrides });
}

const inADay = () => new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

beforeEach(() => {
	m.timelines = [];
	m.runs = [];
	m.created = [];
	m.deleted = [];
	m.config = { announcementsChannelId: "ann-1" };
	m.failCreateAt = 0;
	m.insertRunError = null;
});

describe("every timeline route needs a guildId", () => {
	it.each([
		["get", "/api/timelines"],
		["post", "/api/timelines"],
		["patch", "/api/timelines/t1"],
		["delete", "/api/timelines/t1"],
		["post", "/api/timelines/t1/start"],
		["post", "/api/timelines/t1/stop"],
	] as const)("%s %s answers 400 without one", async (method, path) => {
		expect((await app()[method](path).send({})).status).toBe(400);
	});
});

describe("another guild's timeline is not found", () => {
	it.each([
		["patch", "/api/timelines/t1?guildId=g2"],
		["delete", "/api/timelines/t1?guildId=g2"],
		["post", "/api/timelines/t1/start?guildId=g2"],
		["post", "/api/timelines/t1/stop?guildId=g2"],
	] as const)("%s %s answers 404", async (method, path) => {
		seed("g1", "t1");
		const res = await app()[method](path).send(draft());
		expect(res.status).toBe(404);
		expect(res.body.code).toBe("TIMELINE_NOT_FOUND");
	});
});

describe("GET /api/timelines", () => {
	it("lists this guild's timelines, the built in presets and each timeline's latest run", async () => {
		seed("g1", "t1");
		seed("g2", "t2");
		seedRun("g1", "t1", { status: "stopped" });
		seedRun("g1", "t1", { eventIds: ["a", "b"] });
		const res = await app().get("/api/timelines?guildId=g1");
		expect(res.status).toBe(200);
		expect(res.body.data.timelines.map((row: ITimeline) => row.timelineId)).toEqual(["t1"]);
		expect(res.body.data.presets.map((preset: { presetKey: string }) => preset.presetKey)).toEqual(["kvk-season"]);
		expect(res.body.data.runs).toEqual([expect.objectContaining({ timelineId: "t1", state: "running", eventCount: 2 })]);
	});

	it("shows the running run, not a failed restart stored after it, so Stop stays offered", async () => {
		seed("g1", "t1");
		seedRun("g1", "t1", { eventIds: ["a", "b"] });
		m.failCreateAt = 1;
		const start = await app().post("/api/timelines/t1/start?guildId=g1").send({ anchors: { start: inADay() } });
		expect(start.status).toBe(500);
		expect(m.runs[0]).toEqual(expect.objectContaining({ status: "failed" }));
		const res = await app().get("/api/timelines?guildId=g1");
		expect(res.body.data.runs).toEqual([expect.objectContaining({ timelineId: "t1", state: "running", eventCount: 2 })]);
	});

	it("never drops a running run when other timelines' old runs fill the recent read", async () => {
		seed("g1", "t1");
		seed("g1", "t2");
		seedRun("g1", "t1", { eventIds: ["a"] });
		for (let index = 0; index < BOT_CONSTANTS.TIMELINES.RUNS_READ_MAX; index++) seedRun("g1", "t2", { status: "stopped", runId: `old-${index}` });
		const res = await app().get("/api/timelines?guildId=g1");
		const shown = new Map(res.body.data.runs.map((run: { timelineId: string; state: string }) => [run.timelineId, run.state]));
		expect(shown.get("t1")).toBe("running");
		expect(shown.get("t2")).toBe("stopped");
	});
});

describe("POST /api/timelines", () => {
	it("creates a timeline from a draft", async () => {
		const res = await app().post("/api/timelines?guildId=g1").send(draft());
		expect(res.status).toBe(201);
		expect(res.body.data).toMatchObject({ guildId: "g1", name: "Raid week", presetKey: null });
	});

	it("refuses an invalid draft and names the field", async () => {
		const res = await app().post("/api/timelines?guildId=g1").send(draft({ entries: [] }));
		expect(res.status).toBe(400);
		expect(res.body).toMatchObject({ code: "TIMELINE_INVALID", field: "entries" });
	});

	it("takes the guild from the signed query, never from the body", async () => {
		const res = await app().post("/api/timelines?guildId=g1").send({ ...draft(), guildId: "g2" });
		expect(res.status).toBe(400);
		expect(m.timelines).toHaveLength(0);
	});

	it("copies a built in preset, and refuses one it does not know", async () => {
		const copied = await app().post("/api/timelines?guildId=g1").send({ presetKey: "kvk-season" });
		expect(copied.status).toBe(201);
		expect(copied.body.data).toMatchObject({ presetKey: "kvk-season", guildId: "g1" });
		const again = await app().post("/api/timelines?guildId=g1").send({ presetKey: "kvk-season" });
		expect(again.body.code).toBe("TIMELINE_PRESET_COPIED");
		const unknown = await app().post("/api/timelines?guildId=g1").send({ presetKey: "raid-night" });
		expect(unknown.body).toMatchObject({ code: "TIMELINE_INVALID", field: "presetKey" });
	});

	it("refuses a timeline past the per server limit", async () => {
		for (let index = 0; index < 20; index += 1) seed("g1", `t${index}`);
		const res = await app().post("/api/timelines?guildId=g1").send(draft());
		expect(res.status).toBe(409);
		expect(res.body.code).toBe("TIMELINE_LIMIT");
	});
});

describe("PATCH /api/timelines/:timelineId", () => {
	it("replaces the draft", async () => {
		seed("g1", "t1");
		const res = await app().patch("/api/timelines/t1?guildId=g1").send(draft({ name: "Renamed" }));
		expect(res.status).toBe(200);
		expect(res.body.data.name).toBe("Renamed");
	});

	it("keeps a preset copy's start dates", async () => {
		seed("g1", "t1", { presetKey: "kvk-season", anchors: [{ key: "start", label: "Start", kind: "dateTime" }] });
		const res = await app().patch("/api/timelines/t1?guildId=g1").send(draft({ anchors: [{ key: "other", label: "Other", kind: "dateTime" }] }));
		expect(res.body).toMatchObject({ code: "TIMELINE_INVALID", field: "anchors" });
	});
});

describe("DELETE /api/timelines/:timelineId", () => {
	it("is refused while a start is running", async () => {
		seed("g1", "t1");
		seedRun("g1", "t1");
		const res = await app().delete("/api/timelines/t1?guildId=g1");
		expect(res.status).toBe(409);
		expect(res.body.code).toBe("TIMELINE_RUNNING");
	});

	it("retires a start that slipped in between the running check and the delete", async () => {
		seed("g1", "t1");
		const { timelineStore } = await import("@db/stores/timelineStore.js");
		const realRemove = timelineStore.remove;
		timelineStore.remove = async (guildId: string, timelineId: string) => {
			seedRun(guildId, timelineId, { eventIds: ["late1"] });
			return realRemove(guildId, timelineId);
		};
		expect((await app().delete("/api/timelines/t1?guildId=g1")).status).toBe(200);
		timelineStore.remove = realRemove;
		expect(m.deleted).toEqual(["late1"]);
		expect(m.runs).toHaveLength(0);
	});

	it("deletes a timeline whose start has ended", async () => {
		seed("g1", "t1");
		seedRun("g1", "t1", { endsAt: new Date("2020-01-01T00:00:00.000Z") });
		expect((await app().delete("/api/timelines/t1?guildId=g1")).status).toBe(200);
		expect(m.timelines).toHaveLength(0);
	});
});

describe("POST /api/timelines/:timelineId/start", () => {
	it("refuses a server with no announcements channel", async () => {
		seed("g1", "t1");
		m.config = { announcementsChannelId: null };
		const res = await app().post("/api/timelines/t1/start?guildId=g1").send({ anchors: { start: inADay() } });
		expect(res.status).toBe(409);
		expect(res.body.code).toBe("SETUP_REQUIRED");
	});

	it("starts the timeline and answers the run", async () => {
		seed("g1", "t1");
		const res = await app().post("/api/timelines/t1/start?guildId=g1").send({ anchors: { start: inADay() } });
		expect(res.status).toBe(200);
		expect(res.body.data).toMatchObject({ timelineId: "t1", state: "running", eventCount: 1 });
		expect(m.created).toHaveLength(1);
	});

	it("refuses an unreadable start date and names it", async () => {
		seed("g1", "t1");
		const res = await app().post("/api/timelines/t1/start?guildId=g1").send({ anchors: { start: "soon" } });
		expect(res.body).toMatchObject({ code: "TIMELINE_INVALID", field: "anchors.start" });
	});

	it("rolls back and answers 500 when a create fails mid loop", async () => {
		seed("g1", "t1", { entries: draft().entries.map((entry, index) => ({ entryId: `e${index}`, description: "", prepSteps: [], intervalHours: 0, ...entry, type: "one-time" })) as ITimeline["entries"] });
		m.failCreateAt = 2;
		const res = await app().post("/api/timelines/t1/start?guildId=g1").send({ anchors: { start: inADay() } });
		expect(res.status).toBe(500);
		expect(res.body.code).toBe("TIMELINE_START_FAILED");
		expect(m.deleted).toEqual(["ev1"]);
	});

	it("answers running when another start wins the race", async () => {
		seed("g1", "t1");
		m.insertRunError = Object.assign(new Error("E11000"), { code: 11000 });
		const res = await app().post("/api/timelines/t1/start?guildId=g1").send({ anchors: { start: inADay() } });
		expect(res.status).toBe(409);
		expect(res.body.code).toBe("TIMELINE_RUNNING");
	});
});

describe("POST /api/timelines/:timelineId/stop", () => {
	it("stops the running start", async () => {
		seed("g1", "t1");
		seedRun("g1", "t1");
		const res = await app().post("/api/timelines/t1/stop?guildId=g1");
		expect(res.status).toBe(200);
		expect(res.body.data.state).toBe("stopped");
		expect(m.deleted).toEqual(["old1"]);
	});

	it("answers not running when nothing runs", async () => {
		seed("g1", "t1");
		const res = await app().post("/api/timelines/t1/stop?guildId=g1");
		expect(res.status).toBe(409);
		expect(res.body.code).toBe("TIMELINE_NOT_RUNNING");
	});
});
