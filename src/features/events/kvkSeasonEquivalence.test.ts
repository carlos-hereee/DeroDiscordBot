import { describe, it, expect, vi, beforeEach } from "vitest";
import type { RepliableInteraction } from "discord.js";
import { rokCommanderCopy } from "@base/copy/packs/rok-commander.pack.js";

// ── /events kvk-season makes the same events on the timeline engine (2026-12 item 497) ──
// The expected lists below were CAPTURED from configureKvKSeason before it moved onto the
// timeline engine (inline snapshots written by that code), then left unchanged while the
// command was rebuilt. A difference in any created field (names, types, intervals, dates,
// season end, reminders, prep steps, zone) fails here, which is risk 1 of the plan.

const m = vi.hoisted(() => ({
	created: [] as Record<string, unknown>[],
	deleted: [] as string[],
	existing: [] as Record<string, unknown>[],
	configUpdates: [] as Record<string, unknown>[],
	timelines: [] as Record<string, unknown>[],
	reports: [] as string[],
	running: null as null | { runId: string; eventIds: string[] },
}));

vi.mock("@db/stores/eventStore.js", () => ({
	eventStore: {
		create: async (data: Record<string, unknown>) => {
			m.created.push(data);
			return { ...data, eventId: `ev${m.created.length}` };
		},
		findByGuildId: async () => m.existing,
		deleteInGuild: async (eventId: string) => {
			m.deleted.push(eventId);
			return null;
		},
	},
}));
vi.mock("@db/stores/guildConfigStore.js", () => ({
	guildConfigStore: {
		findByGuildId: async () => ({ guildId: "g1", announcementsChannelId: "chan-1", pluginId: "rok-commander" }),
		update: async (_guildId: string, changes: Record<string, unknown>) => {
			m.configUpdates.push(changes);
			return null;
		},
	},
}));
vi.mock("@db/stores/timelineStore.js", () => ({
	timelineStore: {
		findByPreset: async (guildId: string, presetKey: string) => m.timelines.find((row) => row.guildId === guildId && row.presetKey === presetKey) ?? null,
		insert: async (row: Record<string, unknown>) => {
			m.timelines.push(row);
			return row;
		},
		findRunningRun: async () => m.running,
		insertRun: async (run: unknown) => run,
		markRunStopped: async () => undefined,
	},
}));
vi.mock("@features/schedule/ScheduleBoard.js", () => ({ refreshSchedule: async () => undefined }));
vi.mock("@features/setup/adminLog.js", () => ({ adminLog: { emitFor: () => undefined } }));

const { GuildEventManager, kvkSeasonAnchors, kvkSeasonConflicts } = await import("./GuildEventManager.js");
const { kvkSeasonDraft, KVK_SEASON_PRESET_KEY } = await import("@features/timelines/presets/kvkSeason.js");

const interaction = { guildId: "g1", client: {} } as unknown as RepliableInteraction;
const report = async (answer: { content: string }) => {
	m.reports.push(answer.content);
};

const SEASON_END = new Date("2027-03-01T00:00:00.000Z");
const input = {
	seasonEnd: SEASON_END,
	ruinsFirst: new Date("2027-01-10T12:00:00.000Z"),
	altarFirst: new Date("2027-01-11T18:00:00.000Z"),
	kauEasy: new Date("2027-01-14T00:00:00.000Z"),
	// The three later Kau dates the command worked out (easy plus 14, then 17, then 6 days)
	// and passed in before the timeline engine; the capture run needed them. The rebuilt path
	// derives them from the preset and ignores these.
	kauNormal: new Date("2027-01-28T00:00:00.000Z"),
	kauHard: new Date("2027-02-14T00:00:00.000Z"),
	kauNightmare: new Date("2027-02-20T00:00:00.000Z"),
};

/** Every field a created event carries, prep step ids left out because they are fresh uuids. */
function captured() {
	return m.created.map((event) => ({
		guildId: event.guildId,
		name: event.name,
		description: event.description,
		type: event.type,
		intervalHours: event.intervalHours,
		firstOccurrence: (event.firstOccurrence as Date).toISOString(),
		seasonEnd: (event.seasonEnd as Date).toISOString(),
		reminderOffsets: event.reminderOffsets,
		prepSteps: (event.prepSteps as { label: string; order: number }[]).map(({ label, order }) => ({ label, order })),
		active: event.active,
		hasTimezoneKey: "timezone" in event,
	}));
}

beforeEach(() => {
	m.created = [];
	m.deleted = [];
	m.existing = [];
	m.configUpdates = [];
	m.timelines = [];
	m.reports = [];
	m.running = null;
});

describe("/events kvk-season on the timeline engine", () => {
	it("creates the same six events with the default checklists", async () => {
		await GuildEventManager.configureKvKSeason(interaction, input, report);
		expect(m.configUpdates).toEqual([{ kvkSeasonEnd: SEASON_END }]);
		expect(m.reports).toHaveLength(1);
		expect(captured()).toMatchInlineSnapshot(`
			[
			  {
			    "active": true,
			    "description": "",
			    "firstOccurrence": "2027-01-10T12:00:00.000Z",
			    "guildId": "g1",
			    "hasTimezoneKey": false,
			    "intervalHours": 40,
			    "name": "Ancient Ruins",
			    "prepSteps": [
			      {
			        "label": "Activate stats token",
			        "order": 1,
			      },
			      {
			        "label": "Fetch rune buff",
			        "order": 2,
			      },
			      {
			        "label": "Use army expansion",
			        "order": 3,
			      },
			    ],
			    "reminderOffsets": [
			      30,
			      15,
			    ],
			    "seasonEnd": "2027-03-01T00:00:00.000Z",
			    "type": "recurring",
			  },
			  {
			    "active": true,
			    "description": "",
			    "firstOccurrence": "2027-01-11T18:00:00.000Z",
			    "guildId": "g1",
			    "hasTimezoneKey": false,
			    "intervalHours": 86,
			    "name": "Altar of Darkness",
			    "prepSteps": [
			      {
			        "label": "Stockpile offerings",
			        "order": 1,
			      },
			      {
			        "label": "Activate stats token",
			        "order": 2,
			      },
			    ],
			    "reminderOffsets": [
			      30,
			      15,
			    ],
			    "seasonEnd": "2027-03-01T00:00:00.000Z",
			    "type": "recurring",
			  },
			  {
			    "active": true,
			    "description": "",
			    "firstOccurrence": "2027-01-14T00:00:00.000Z",
			    "guildId": "g1",
			    "hasTimezoneKey": false,
			    "intervalHours": 0,
			    "name": "Trial of Kau Karuak, Easy",
			    "prepSteps": [
			      {
			        "label": "Prepare siege units",
			        "order": 1,
			      },
			      {
			        "label": "Activate stats token",
			        "order": 2,
			      },
			    ],
			    "reminderOffsets": [
			      30,
			      15,
			    ],
			    "seasonEnd": "2027-03-01T00:00:00.000Z",
			    "type": "one-time",
			  },
			  {
			    "active": true,
			    "description": "",
			    "firstOccurrence": "2027-01-28T00:00:00.000Z",
			    "guildId": "g1",
			    "hasTimezoneKey": false,
			    "intervalHours": 0,
			    "name": "Trial of Kau Karuak, Normal",
			    "prepSteps": [
			      {
			        "label": "Prepare siege units",
			        "order": 1,
			      },
			      {
			        "label": "Activate stats token",
			        "order": 2,
			      },
			    ],
			    "reminderOffsets": [
			      30,
			      15,
			    ],
			    "seasonEnd": "2027-03-01T00:00:00.000Z",
			    "type": "one-time",
			  },
			  {
			    "active": true,
			    "description": "",
			    "firstOccurrence": "2027-02-14T00:00:00.000Z",
			    "guildId": "g1",
			    "hasTimezoneKey": false,
			    "intervalHours": 0,
			    "name": "Trial of Kau Karuak, Hard",
			    "prepSteps": [
			      {
			        "label": "Prepare siege units",
			        "order": 1,
			      },
			      {
			        "label": "Activate stats token",
			        "order": 2,
			      },
			    ],
			    "reminderOffsets": [
			      30,
			      15,
			    ],
			    "seasonEnd": "2027-03-01T00:00:00.000Z",
			    "type": "one-time",
			  },
			  {
			    "active": true,
			    "description": "",
			    "firstOccurrence": "2027-02-20T00:00:00.000Z",
			    "guildId": "g1",
			    "hasTimezoneKey": false,
			    "intervalHours": 0,
			    "name": "Trial of Kau Karuak, Nightmare",
			    "prepSteps": [
			      {
			        "label": "Prepare siege units",
			        "order": 1,
			      },
			      {
			        "label": "Activate stats token",
			        "order": 2,
			      },
			    ],
			    "reminderOffsets": [
			      30,
			      15,
			    ],
			    "seasonEnd": "2027-03-01T00:00:00.000Z",
			    "type": "one-time",
			  },
			]
		`);
	});

	it("applies a customized checklist to every event, in order", async () => {
		await GuildEventManager.configureKvKSeason(interaction, { ...input, customChecklist: ["Shield up", "Heal troops"] }, report);
		expect(captured()).toMatchInlineSnapshot(`
			[
			  {
			    "active": true,
			    "description": "",
			    "firstOccurrence": "2027-01-10T12:00:00.000Z",
			    "guildId": "g1",
			    "hasTimezoneKey": false,
			    "intervalHours": 40,
			    "name": "Ancient Ruins",
			    "prepSteps": [
			      {
			        "label": "Shield up",
			        "order": 1,
			      },
			      {
			        "label": "Heal troops",
			        "order": 2,
			      },
			    ],
			    "reminderOffsets": [
			      30,
			      15,
			    ],
			    "seasonEnd": "2027-03-01T00:00:00.000Z",
			    "type": "recurring",
			  },
			  {
			    "active": true,
			    "description": "",
			    "firstOccurrence": "2027-01-11T18:00:00.000Z",
			    "guildId": "g1",
			    "hasTimezoneKey": false,
			    "intervalHours": 86,
			    "name": "Altar of Darkness",
			    "prepSteps": [
			      {
			        "label": "Shield up",
			        "order": 1,
			      },
			      {
			        "label": "Heal troops",
			        "order": 2,
			      },
			    ],
			    "reminderOffsets": [
			      30,
			      15,
			    ],
			    "seasonEnd": "2027-03-01T00:00:00.000Z",
			    "type": "recurring",
			  },
			  {
			    "active": true,
			    "description": "",
			    "firstOccurrence": "2027-01-14T00:00:00.000Z",
			    "guildId": "g1",
			    "hasTimezoneKey": false,
			    "intervalHours": 0,
			    "name": "Trial of Kau Karuak, Easy",
			    "prepSteps": [
			      {
			        "label": "Shield up",
			        "order": 1,
			      },
			      {
			        "label": "Heal troops",
			        "order": 2,
			      },
			    ],
			    "reminderOffsets": [
			      30,
			      15,
			    ],
			    "seasonEnd": "2027-03-01T00:00:00.000Z",
			    "type": "one-time",
			  },
			  {
			    "active": true,
			    "description": "",
			    "firstOccurrence": "2027-01-28T00:00:00.000Z",
			    "guildId": "g1",
			    "hasTimezoneKey": false,
			    "intervalHours": 0,
			    "name": "Trial of Kau Karuak, Normal",
			    "prepSteps": [
			      {
			        "label": "Shield up",
			        "order": 1,
			      },
			      {
			        "label": "Heal troops",
			        "order": 2,
			      },
			    ],
			    "reminderOffsets": [
			      30,
			      15,
			    ],
			    "seasonEnd": "2027-03-01T00:00:00.000Z",
			    "type": "one-time",
			  },
			  {
			    "active": true,
			    "description": "",
			    "firstOccurrence": "2027-02-14T00:00:00.000Z",
			    "guildId": "g1",
			    "hasTimezoneKey": false,
			    "intervalHours": 0,
			    "name": "Trial of Kau Karuak, Hard",
			    "prepSteps": [
			      {
			        "label": "Shield up",
			        "order": 1,
			      },
			      {
			        "label": "Heal troops",
			        "order": 2,
			      },
			    ],
			    "reminderOffsets": [
			      30,
			      15,
			    ],
			    "seasonEnd": "2027-03-01T00:00:00.000Z",
			    "type": "one-time",
			  },
			  {
			    "active": true,
			    "description": "",
			    "firstOccurrence": "2027-02-20T00:00:00.000Z",
			    "guildId": "g1",
			    "hasTimezoneKey": false,
			    "intervalHours": 0,
			    "name": "Trial of Kau Karuak, Nightmare",
			    "prepSteps": [
			      {
			        "label": "Shield up",
			        "order": 1,
			      },
			      {
			        "label": "Heal troops",
			        "order": 2,
			      },
			    ],
			    "reminderOffsets": [
			      30,
			      15,
			    ],
			    "seasonEnd": "2027-03-01T00:00:00.000Z",
			    "type": "one-time",
			  },
			]
		`);
	});

	it("retires only the active KvK named events that carry a season end before creating the new set", async () => {
		m.existing = [
			{ eventId: "old-ruins", name: "Ancient Ruins", seasonEnd: new Date("2026-12-01T00:00:00.000Z") },
			{ eventId: "stream", name: "Weekly stream", seasonEnd: null },
			{ eventId: "own-ruins", name: "Ancient Ruins", seasonEnd: null },
		];
		await GuildEventManager.configureKvKSeason(interaction, input, report);
		expect(m.deleted).toEqual(["old-ruins"]);
		expect(m.created).toHaveLength(6);
	});

	it("leaves the running KvK start's own events to the engine, so a failed restart keeps them", async () => {
		m.running = { runId: "run-1", eventIds: ["run-ruins"] };
		m.existing = [
			{ eventId: "run-ruins", name: "Ancient Ruins", seasonEnd: new Date("2027-02-01T00:00:00.000Z") },
			{ eventId: "legacy-altar", name: "Altar of Darkness", seasonEnd: new Date("2026-12-01T00:00:00.000Z") },
		];
		await GuildEventManager.configureKvKSeason(interaction, input, report);
		// The sweep retires the legacy event; the engine retires the run's event once the new set exists.
		expect(m.deleted).toEqual(["legacy-altar", "run-ruins"]);
	});

	it("checks the dates against the copy's own end, not the typed season end", () => {
		// An admin moved the copy's end 60 days before the season end, so ruins on 10 January
		// falls after it although it is before the typed 1 March.
		const copy = { ...kvkSeasonDraft(), end: { anchorKey: "seasonEnd", offsetMinutes: -60 * 24 * 60 } };
		expect(kvkSeasonConflicts(copy, kvkSeasonAnchors(input))).toContain(rokCommanderCopy.configureReminders.ruinsAfterSeason);
		expect(kvkSeasonConflicts(kvkSeasonDraft(), kvkSeasonAnchors(input))).toEqual([]);
	});

	it("refuses a start the copy's end rules out before writing anything", async () => {
		m.timelines = [{ ...kvkSeasonDraft(), end: { anchorKey: "seasonEnd", offsetMinutes: -60 * 24 * 60 }, timelineId: "t-kvk", guildId: "g1", presetKey: KVK_SEASON_PRESET_KEY }];
		m.existing = [{ eventId: "old-ruins", name: "Ancient Ruins", seasonEnd: new Date("2026-12-01T00:00:00.000Z") }];
		await GuildEventManager.configureKvKSeason(interaction, input, report);
		expect(m.created).toEqual([]);
		expect(m.deleted).toEqual([]);
		expect(m.configUpdates).toEqual([]);
		expect(m.reports).toEqual([expect.stringContaining(rokCommanderCopy.configureReminders.ruinsAfterSeason)]);
	});
});
