import { BOT_CONSTANTS } from "@base/constants/BOT_CONSTANTS.js";
import type { TimelineDraft, TimelineEntry } from "../timeline.types.js";

// ── the KvK season preset (2026-12 item 497) ──
// What:  the Rise of Kingdoms KvK season as one filled in timeline, and the one home of the
//        season's cadence and default prep steps. Its four anchors
//        are the four inputs /events kvk-season asks for (D2).
// Who:   presets/index.ts (the built in list a server copies), kvkSeasonSubcommand.ts (the
//        Kau dates its confirmation shows) and GuildEventManager.configureKvKSeason.
// Why the zone is null: the KvK events have always been stored with no zone, and no entry
//        here repeats weekly, so a zone would change nothing but the equivalence (AFK decision).

const DAY_MINUTES = 24 * 60;

export const KVK_SEASON_PRESET_KEY = "kvk-season";

/** The anchor keys /events kvk-season fills. A copy of this preset keeps exactly these. */
export const KVK_ANCHORS = {
	ruins: "ruins",
	altar: "altar",
	kau: "kau",
	seasonEnd: "seasonEnd",
} as const;

// Game patch values. Ruins every 40 hours and Altar every 86; Kau Normal 14 days after Easy,
// Hard 17 days after Normal and Nightmare 6 days after Hard (so 14, 31 and 37 after Easy).
const RUINS_INTERVAL_HOURS = 40;
const ALTAR_INTERVAL_HOURS = 86;
const KAU_DAYS_AFTER_EASY = { normal: 14, hard: 31, nightmare: 37 } as const;

const SIEGE_STEPS = [
	{ label: "Prepare siege units", order: 1 },
	{ label: "Activate stats token", order: 2 },
];

function kauEntry(entryId: string, name: string, daysAfterEasy: number): TimelineEntry {
	return {
		entryId,
		name,
		description: "",
		anchorKey: KVK_ANCHORS.kau,
		offsetMinutes: daysAfterEasy * DAY_MINUTES,
		type: "one-time",
		intervalHours: 0,
		reminderOffsets: [...BOT_CONSTANTS.DEFAULT_REMINDER_OFFSETS],
		prepSteps: SIEGE_STEPS.map((step) => ({ ...step })),
	};
}

/** A fresh copy of the preset's data, safe to store or change. Entry ids are stable keys a copy keeps. */
export function kvkSeasonDraft(): TimelineDraft {
	return {
		name: "KvK season",
		description: "Ancient Ruins, Altar of Darkness and the Trials of Kau Karuak until the season ends.",
		timezone: null,
		anchors: [
			{ key: KVK_ANCHORS.ruins, label: "Next Ancient Ruins", kind: "dateTime" },
			{ key: KVK_ANCHORS.altar, label: "Next Altar of Darkness", kind: "dateTime" },
			{ key: KVK_ANCHORS.kau, label: "Trial of Kau Karuak, Easy", kind: "date" },
			{ key: KVK_ANCHORS.seasonEnd, label: "Season end", kind: "date" },
		],
		entries: [
			{
				entryId: "ruins",
				name: "Ancient Ruins",
				description: "",
				anchorKey: KVK_ANCHORS.ruins,
				offsetMinutes: 0,
				type: "recurring",
				intervalHours: RUINS_INTERVAL_HOURS,
				reminderOffsets: [...BOT_CONSTANTS.DEFAULT_REMINDER_OFFSETS],
				prepSteps: [
					{ label: "Activate stats token", order: 1 },
					{ label: "Fetch rune buff", order: 2 },
					{ label: "Use army expansion", order: 3 },
				],
			},
			{
				entryId: "altar_of_darkness",
				name: "Altar of Darkness",
				description: "",
				anchorKey: KVK_ANCHORS.altar,
				offsetMinutes: 0,
				type: "recurring",
				intervalHours: ALTAR_INTERVAL_HOURS,
				reminderOffsets: [...BOT_CONSTANTS.DEFAULT_REMINDER_OFFSETS],
				prepSteps: [
					{ label: "Stockpile offerings", order: 1 },
					{ label: "Activate stats token", order: 2 },
				],
			},
			kauEntry("kau_karuak_easy", "Trial of Kau Karuak, Easy", 0),
			kauEntry("kau_karuak_normal", "Trial of Kau Karuak, Normal", KAU_DAYS_AFTER_EASY.normal),
			kauEntry("kau_karuak_hard", "Trial of Kau Karuak, Hard", KAU_DAYS_AFTER_EASY.hard),
			kauEntry("kau_karuak_nightmare", "Trial of Kau Karuak, Nightmare", KAU_DAYS_AFTER_EASY.nightmare),
		],
		end: { anchorKey: KVK_ANCHORS.seasonEnd, offsetMinutes: 0 },
	};
}

/** Every event name the preset makes: the legacy sweep retires active events with these names and a season end (A8). */
export const KVK_EVENT_NAMES: ReadonlySet<string> = new Set(kvkSeasonDraft().entries.map((entry) => entry.name));

/** The Kau Normal, Hard and Nightmare dates for an Easy date, from the preset's own offsets, for the confirmation embed. */
export function kvkKauDates(kauEasy: Date): { kauNormal: Date; kauHard: Date; kauNightmare: Date } {
	const after = (days: number) => new Date(kauEasy.getTime() + days * DAY_MINUTES * 60 * 1000);
	return { kauNormal: after(KAU_DAYS_AFTER_EASY.normal), kauHard: after(KAU_DAYS_AFTER_EASY.hard), kauNightmare: after(KAU_DAYS_AFTER_EASY.nightmare) };
}
