import { describe, it, expect, vi } from "vitest";
import type { ITimeline } from "./timeline.types.js";

// ── timelineEngine under USE_REMOTE_EVENTS ──
// The engine calls only eventStore, which routes to the platform server when the flag is on.
// This runs the real eventStore with the remote store mocked, so a start and a stop reach the
// server's create and delete, and one delete the server refuses does not keep a run running
// (2026-12 item 497).

const m = vi.hoisted(() => ({ created: 0, deleted: [] as string[], stopped: [] as string[], stopping: false }));

vi.mock("@utils/config.js", async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), useRemoteEvents: true }));
vi.mock("@db/models/Event.js", () => ({ default: {} }));
vi.mock("@db/stores/remoteEventStore.js", () => ({
	remoteEventStore: {
		create: async (data: Record<string, unknown>) => {
			m.created += 1;
			return { ...data, eventId: `remote${m.created}` };
		},
		delete: async (eventId: string) => {
			if (eventId === "remote1") throw new Error("404 from the platform server");
			m.deleted.push(eventId);
			return null;
		},
	},
}));
vi.mock("@db/stores/timelineStore.js", () => ({
	timelineStore: {
		findRunningRun: async () => (m.stopping ? { runId: "r1", timelineId: "t1", guildId: "g1", eventIds: ["remote1", "remote2"], status: "running", endsAt: null } : null),
		insertRun: async (run: unknown) => run,
		markRunStopped: async (_guildId: string, runId: string) => {
			m.stopped.push(runId);
		},
	},
}));
vi.mock("@features/schedule/ScheduleBoard.js", () => ({ refreshSchedule: async () => undefined }));

const { startTimeline, stopTimeline } = await import("./timelineEngine.js");

const timeline: ITimeline = {
	timelineId: "t1",
	guildId: "g1",
	name: "Season",
	description: "",
	presetKey: null,
	timezone: null,
	anchors: [{ key: "start", label: "Start", kind: "date" }],
	entries: [
		{ entryId: "a", name: "A", description: "", anchorKey: "start", offsetMinutes: 0, type: "one-time", intervalHours: 0, reminderOffsets: [15], prepSteps: [] },
		{ entryId: "b", name: "B", description: "", anchorKey: "start", offsetMinutes: 60, type: "one-time", intervalHours: 0, reminderOffsets: [15], prepSteps: [] },
	],
	end: null,
};

describe("timelineEngine with remote events", () => {
	it("creates through the platform server and stops even when the server refuses one delete", async () => {
		const run = await startTimeline({ guildId: "g1", timeline, anchors: { start: new Date("2027-01-01T00:00:00.000Z") }, endsAt: null });
		expect(run.eventIds).toEqual(["remote1", "remote2"]);
		m.stopping = true;
		await stopTimeline({ guildId: "g1", timelineId: "t1" });
		expect(m.deleted).toEqual(["remote2"]);
		expect(m.stopped).toEqual(["r1"]);
	});
});
