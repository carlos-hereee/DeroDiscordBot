import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ITimeline, ITimelineRun } from "./timeline.types.js";

// ── timelineEngine ──
// A start makes every event through eventStore, a second start replaces the first, a failed
// create rolls back, a stop finishes even when an event is already gone, and nothing reads
// another guild's run (2026-12 item 497). The stores are mocked: house rule 6 keeps store
// methods untested, and the engine's job is the order of calls.

const m = vi.hoisted(() => ({
	created: [] as Record<string, unknown>[],
	deleted: [] as string[],
	failCreateAt: 0,
	failDeleteOf: null as string | null,
	running: null as unknown,
	insertedRuns: [] as Record<string, unknown>[],
	stopped: [] as string[],
	reopened: [] as string[],
	insertRunError: null as unknown,
	runReads: [] as [string, string][],
	refreshes: 0,
}));

vi.mock("@db/stores/eventStore.js", () => ({
	eventStore: {
		create: async (data: Record<string, unknown>) => {
			if (m.failCreateAt > 0 && m.created.length + 1 === m.failCreateAt) throw new Error("create refused");
			m.created.push(data);
			return { ...data, eventId: `ev${m.created.length}` };
		},
		deleteInGuild: async (eventId: string) => {
			if (eventId === m.failDeleteOf) throw new Error("already gone on the server");
			m.deleted.push(eventId);
			return null;
		},
	},
}));

vi.mock("@db/stores/timelineStore.js", () => ({
	timelineStore: {
		findRunningRun: async (guildId: string, timelineId: string) => {
			m.runReads.push([guildId, timelineId]);
			const run = m.running as ITimelineRun | null;
			return run && run.guildId === guildId && run.timelineId === timelineId ? run : null;
		},
		insertRun: async (run: Record<string, unknown>) => {
			if (run.status === "running" && m.insertRunError) throw m.insertRunError;
			m.insertedRuns.push(run);
			return run;
		},
		markRunStopped: async (_guildId: string, runId: string) => {
			m.stopped.push(runId);
		},
		reopenRun: async (_guildId: string, runId: string) => {
			m.reopened.push(runId);
		},
	},
}));

vi.mock("@features/schedule/ScheduleBoard.js", () => ({
	refreshSchedule: async () => {
		m.refreshes += 1;
	},
}));

const { buildTimelineEvents, runStateOf, startTimeline, stopTimeline, TimelineRunningError, TimelineStartFailedError } = await import("./timelineEngine.js");

const DAY_MIN = 24 * 60;
const START = new Date("2027-03-01T12:00:00.000Z");
const LATER = new Date("2027-03-05T00:00:00.000Z");
const END = new Date("2027-04-01T00:00:00.000Z");
const client = {} as never;

function timeline(overrides: Partial<ITimeline> = {}): ITimeline {
	return {
		timelineId: "t1",
		guildId: "g1",
		name: "Season",
		description: "",
		presetKey: null,
		timezone: "America/Chicago",
		anchors: [
			{ key: "start", label: "Start", kind: "dateTime" },
			{ key: "later", label: "Later", kind: "dateTime" },
		],
		entries: [
			{ entryId: "e1", name: "Raid", description: "Bring food", anchorKey: "start", offsetMinutes: 0, type: "recurring", intervalHours: 40, reminderOffsets: [30, 15], prepSteps: [{ label: "Heal", order: 1 }] },
			{ entryId: "e2", name: "Boss", description: "", anchorKey: "later", offsetMinutes: 2 * DAY_MIN, type: "one-time", intervalHours: 0, reminderOffsets: [10], prepSteps: [] },
			{ entryId: "e3", name: "Weekly", description: "", anchorKey: "start", offsetMinutes: 60, type: "recurring", intervalHours: 168, reminderOffsets: [5], prepSteps: [] },
		],
		end: { anchorKey: "start", offsetMinutes: 31 * DAY_MIN },
		...overrides,
	};
}

function runningRun(overrides: Partial<ITimelineRun> = {}): ITimelineRun {
	return { runId: "old", timelineId: "t1", guildId: "g1", anchors: { start: START }, eventIds: ["old1", "old2"], endsAt: END, status: "running", startedAt: START, stoppedAt: null, ...overrides };
}

const anchors = { start: START, later: LATER };

beforeEach(() => {
	m.created = [];
	m.deleted = [];
	m.failCreateAt = 0;
	m.failDeleteOf = null;
	m.running = null;
	m.insertedRuns = [];
	m.stopped = [];
	m.reopened = [];
	m.insertRunError = null;
	m.runReads = [];
	m.refreshes = 0;
});

describe("buildTimelineEvents", () => {
	it("counts each entry from its own anchor and gives every event the end", () => {
		const events = buildTimelineEvents({ guildId: "g1", timeline: timeline(), anchors, endsAt: END });
		expect(events.map((event) => (event.firstOccurrence as Date).toISOString())).toEqual(["2027-03-01T12:00:00.000Z", "2027-03-07T00:00:00.000Z", "2027-03-01T13:00:00.000Z"]);
		expect(events.every((event) => event.seasonEnd === END)).toBe(true);
	});

	it("writes the zone only on a weekly entry", () => {
		const events = buildTimelineEvents({ guildId: "g1", timeline: timeline(), anchors, endsAt: END });
		expect("timezone" in events[0]).toBe(false);
		expect("timezone" in events[1]).toBe(false);
		expect(events[2].timezone).toBe("America/Chicago");
	});

	it("gives each event its own prep step ids, or the override list for every event", () => {
		const own = buildTimelineEvents({ guildId: "g1", timeline: timeline(), anchors, endsAt: null });
		expect(own[0].prepSteps).toEqual([{ id: expect.any(String), label: "Heal", order: 1 }]);
		expect(own[0].seasonEnd).toBeNull();
		const overridden = buildTimelineEvents({ guildId: "g1", timeline: timeline(), anchors, endsAt: null, prepStepsOverride: ["X", "Y"] });
		expect(overridden[1].prepSteps).toEqual([
			{ id: expect.any(String), label: "X", order: 1 },
			{ id: expect.any(String), label: "Y", order: 2 },
		]);
	});
});

describe("startTimeline", () => {
	it("makes every event through eventStore and stores a running run naming them", async () => {
		const run = await startTimeline({ guildId: "g1", timeline: timeline(), anchors, endsAt: END, client });
		expect(m.created).toHaveLength(3);
		expect(run.status).toBe("running");
		expect(run.eventIds).toEqual(["ev1", "ev2", "ev3"]);
		expect(run.endsAt).toBe(END);
		expect(m.refreshes).toBe(1);
	});

	it("replaces the events of the last start instead of doubling them", async () => {
		m.running = runningRun();
		await startTimeline({ guildId: "g1", timeline: timeline(), anchors, endsAt: END });
		expect(m.deleted).toEqual(["old1", "old2"]);
		expect(m.stopped).toEqual(["old"]);
		expect(m.created).toHaveLength(3);
	});

	it("rolls back every event it made when the third create fails, and stores the run as failed", async () => {
		m.failCreateAt = 3;
		await expect(startTimeline({ guildId: "g1", timeline: timeline(), anchors, endsAt: END })).rejects.toBeInstanceOf(TimelineStartFailedError);
		expect(m.deleted).toEqual(["ev1", "ev2"]);
		expect(m.insertedRuns).toHaveLength(1);
		expect(m.insertedRuns[0].status).toBe("failed");
	});

	it("leaves the last start running, events and all, when a restart fails", async () => {
		m.running = runningRun();
		m.failCreateAt = 2;
		await expect(startTimeline({ guildId: "g1", timeline: timeline(), anchors, endsAt: END })).rejects.toBeInstanceOf(TimelineStartFailedError);
		expect(m.deleted).toEqual(["ev1"]);
		expect(m.stopped).toEqual([]);
	});

	it("gives the last start its slot back when the new run cannot be stored", async () => {
		m.running = runningRun();
		m.insertRunError = new Error("write concern timeout");
		await expect(startTimeline({ guildId: "g1", timeline: timeline(), anchors, endsAt: END })).rejects.toBeInstanceOf(TimelineStartFailedError);
		expect(m.deleted).toEqual(["ev1", "ev2", "ev3"]);
		expect(m.reopened).toEqual(["old"]);
		expect(m.insertedRuns.map((run) => run.status)).toEqual(["failed"]);
	});

	it("rolls back and answers running when another start wins the race for the running slot", async () => {
		m.insertRunError = Object.assign(new Error("E11000 duplicate key"), { code: 11000 });
		await expect(startTimeline({ guildId: "g1", timeline: timeline(), anchors, endsAt: END })).rejects.toBeInstanceOf(TimelineRunningError);
		expect(m.deleted).toEqual(["ev1", "ev2", "ev3"]);
		expect(m.insertedRuns.map((run) => run.status)).toEqual(["failed"]);
	});

	it("retires the previous start's events when it loses the race after stopping that start", async () => {
		m.running = runningRun();
		m.insertRunError = Object.assign(new Error("E11000 duplicate key"), { code: 11000 });
		await expect(startTimeline({ guildId: "g1", timeline: timeline(), anchors, endsAt: END })).rejects.toBeInstanceOf(TimelineRunningError);
		expect(m.deleted).toEqual(["ev1", "ev2", "ev3", "old1", "old2"]);
		expect(m.reopened).toEqual([]);
	});

	it("never starts a timeline read for another guild", async () => {
		await expect(startTimeline({ guildId: "g2", timeline: timeline(), anchors, endsAt: END })).rejects.toThrow("does not belong");
		expect(m.created).toHaveLength(0);
		expect(m.runReads).toHaveLength(0);
	});
});

describe("stopTimeline", () => {
	it("retires the running start's events and stores it stopped", async () => {
		m.running = runningRun({ endsAt: null });
		const run = await stopTimeline({ guildId: "g1", timelineId: "t1", client });
		expect(run?.status).toBe("stopped");
		expect(run?.stoppedAt).toBeInstanceOf(Date);
		expect(m.deleted).toEqual(["old1", "old2"]);
		expect(m.stopped).toEqual(["old"]);
		expect(m.refreshes).toBe(1);
	});

	it("leaves an ended start as it is: its events were archived at the end", async () => {
		m.running = runningRun({ endsAt: new Date("2020-01-01T00:00:00.000Z") });
		expect(await stopTimeline({ guildId: "g1", timelineId: "t1" })).toBeNull();
		expect(m.deleted).toHaveLength(0);
		expect(m.stopped).toHaveLength(0);
	});

	it("still stops when one event is already gone and its delete throws", async () => {
		m.running = runningRun({ endsAt: null });
		m.failDeleteOf = "old1";
		await stopTimeline({ guildId: "g1", timelineId: "t1" });
		expect(m.deleted).toEqual(["old2"]);
		expect(m.stopped).toEqual(["old"]);
	});

	it("reads only the asking guild's run, so another guild's timeline is never touched", async () => {
		m.running = runningRun();
		expect(await stopTimeline({ guildId: "g2", timelineId: "t1" })).toBeNull();
		expect(m.runReads).toEqual([["g2", "t1"]]);
		expect(m.deleted).toHaveLength(0);
	});
});

describe("runStateOf", () => {
	it("reads a running run past its end as ended, and leaves the rest as stored", () => {
		expect(runStateOf(runningRun(), new Date("2027-04-02T00:00:00.000Z"))).toBe("ended");
		expect(runStateOf(runningRun(), new Date("2027-03-02T00:00:00.000Z"))).toBe("running");
		expect(runStateOf(runningRun({ endsAt: null }), new Date("2030-01-01T00:00:00.000Z"))).toBe("running");
		expect(runStateOf(runningRun({ status: "stopped" }))).toBe("stopped");
	});
});
