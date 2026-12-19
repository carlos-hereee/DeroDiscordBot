import { v4 } from "uuid";
import { timelineStore } from "@db/stores/timelineStore.js";
import { isDuplicateKeyError } from "@utils/mongoErrors.js";
import type { ITimeline, TimelineDraft } from "../timeline.types.js";
import { KVK_SEASON_PRESET_KEY, kvkSeasonDraft } from "./kvkSeason.js";

// ── built in timeline presets (2026-12 item 497, D2) ──
// What:  the read only timelines the bot ships, which any server copies into its own list
//        and may then edit. One today, the KvK season.
// Who:   api/routes/timelines.routes.ts (the list and Use this preset) and
//        GuildEventManager.configureKvKSeason (/events kvk-season starts the guild's copy).

/** Each built in preset's key and a function that hands back a fresh copy of its data. */
const BUILT_IN_PRESETS: ReadonlyMap<string, () => TimelineDraft> = new Map([[KVK_SEASON_PRESET_KEY, kvkSeasonDraft]]);

/** The built in presets as the dashboard lists them: each key with a fresh copy of its data. */
export function listPresets(): { presetKey: string; timeline: TimelineDraft }[] {
	return [...BUILT_IN_PRESETS].map(([presetKey, draft]) => ({ presetKey, timeline: draft() }));
}

export function isPresetKey(value: unknown): value is string {
	return typeof value === "string" && BUILT_IN_PRESETS.has(value);
}

/** Store a new copy of a preset in the guild's timelines. The caller checks the per server limit. */
export async function copyPresetIntoGuild(guildId: string, presetKey: string): Promise<ITimeline> {
	const draft = BUILT_IN_PRESETS.get(presetKey);
	if (!draft) throw new Error(`Unknown timeline preset ${presetKey}`);
	return timelineStore.insert({ ...draft(), timelineId: v4(), guildId, presetKey });
}

/**
 * The guild's copy of a preset, made on first use. /events kvk-season calls this, so a server
 * at its timeline limit still gets its KvK copy: the command made these events long before
 * timelines had a limit.
 */
export async function findOrCopyPreset(guildId: string, presetKey: string): Promise<ITimeline> {
	const existing = await timelineStore.findByPreset(guildId, presetKey);
	if (existing) return existing;
	try {
		return await copyPresetIntoGuild(guildId, presetKey);
	} catch (error) {
		// Another first use stored the copy between the read and the insert (the one copy per
		// preset index refused this one), so that copy is the guild's.
		const stored = isDuplicateKeyError(error) ? await timelineStore.findByPreset(guildId, presetKey) : null;
		if (stored) return stored;
		throw error;
	}
}
