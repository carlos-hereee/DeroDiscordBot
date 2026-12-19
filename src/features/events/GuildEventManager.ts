import type { RepliableInteraction } from "discord.js";
import { eventStore } from "@db/stores/eventStore.js";
import { guildConfigStore } from "@db/stores/guildConfigStore.js";
import { rokCommanderCopy } from "@base/copy/packs/rok-commander.pack.js";
import { LOG_MESSAGES } from "@base/constants/log-messages.js";
import { adminLog } from "@features/setup/adminLog.js";
import { setupCopy } from "@features/setup/setupCopy.js";
import { startTimeline } from "@features/timelines/timelineEngine.js";
import { checkStartValues, endOf } from "@features/timelines/timelineValidation.js";
import type { ITimeline } from "@features/timelines/timeline.types.js";
import { findOrCopyPreset } from "@features/timelines/presets/index.js";
import { timelineStore } from "@db/stores/timelineStore.js";
import { KVK_ANCHORS, KVK_EVENT_NAMES, KVK_SEASON_PRESET_KEY } from "@features/timelines/presets/kvkSeason.js";

// ── GuildEventManager ──
// What:  the KvK season builder behind /events kvk-season. Since 2026-12 item 497 it makes no
//        event itself: it starts the guild's copy of the KvK season preset on the timeline
//        engine, which is the one create path for timeline events.
// Who:   kvkSeasonSubcommand.ts, after the admin confirms the dates and picks a checklist.

interface IKvKSeasonInput {
	seasonEnd: Date;
	ruinsFirst: Date;
	altarFirst: Date;
	// Kau Normal, Hard and Nightmare are the preset's own entries, counted from this date.
	kauEasy: Date;
	// NOTE: channelId intentionally removed. source of truth is
	// guildConfig.announcementsChannelId, resolved at fire time by ReminderJob.

	// The admin's typed checklist from Customize, applied in order to every event of this
	// start. Undefined keeps each entry's own prep steps from the preset copy. Events store
	// their own copy, so a later change never alters a running season's reminders. The
	// command has already trimmed the lines and dropped empty ones.
	customChecklist?: readonly string[];
}

/** The command's four dates as the KvK timeline's anchors, keyed as the preset keys them. */
export function kvkSeasonAnchors(input: Pick<IKvKSeasonInput, "seasonEnd" | "ruinsFirst" | "altarFirst" | "kauEasy">): Record<string, Date> {
	return {
		[KVK_ANCHORS.ruins]: input.ruinsFirst,
		[KVK_ANCHORS.altar]: input.altarFirst,
		[KVK_ANCHORS.kau]: input.kauEasy,
		[KVK_ANCHORS.seasonEnd]: input.seasonEnd,
	};
}

// Each start date the command types, with the line it shows when that date falls at or after the end.
const KVK_RANGE_LINES: readonly [string, string][] = [
	[KVK_ANCHORS.ruins, rokCommanderCopy.configureReminders.ruinsAfterSeason],
	[KVK_ANCHORS.altar, rokCommanderCopy.configureReminders.altarAfterSeason],
	[KVK_ANCHORS.kau, rokCommanderCopy.configureReminders.kauAfterSeason],
];

/**
 * The date conflicts a KvK start with these dates meets on the guild's copy, as the admin
 * reads them; empty when it may start. The range is checked against the COPY's own end
 * (endOf), not the typed season end, and then the same checkStartValues the dashboard's start
 * runs, so the command and the dashboard refuse the same starts (2026-12 item 497 review fix).
 */
export function kvkSeasonConflicts(timeline: Pick<ITimeline, "entries" | "end">, anchors: Record<string, Date>): string[] {
	const endsAt = endOf(timeline, anchors);
	const usedKeys = new Set(timeline.entries.map((entry) => entry.anchorKey));
	const conflicts = endsAt ? KVK_RANGE_LINES.filter(([key]) => usedKeys.has(key) && anchors[key].getTime() >= endsAt.getTime()).map(([, line]) => line) : [];
	if (conflicts.length > 0) return conflicts;
	// Anything else the start check refuses (an edited entry the dates make unschedulable) has
	// no line of its own, so it reads as the command's general failure.
	return checkStartValues(timeline, anchors).ok ? [] : [rokCommanderCopy.responses.kvkConfigureFailed];
}

/** Where configureKvKSeason's one result line goes: the caller's prompt, or the interaction's own reply. */
export type KvKSeasonReport = (answer: { content: string }) => Promise<unknown>;

// ── persist the canonical KvK season end ──
// GuildConfig.kvkSeasonEnd is what the dashboard reads when an admin opts a new event into
// KvK mode, so every run of the command rolls it forward. Awaited, not fired and forgotten,
// so the dashboard never reads the previous season moments after the reply. A guild with no
// config row (setup never ran) still gets its events; the gap is logged.
async function persistSeasonEnd(guildId: string, hasConfig: boolean, seasonEnd: Date): Promise<void> {
	if (hasConfig) {
		await guildConfigStore.update(guildId, { kvkSeasonEnd: seasonEnd });
	} else {
		console.warn(LOG_MESSAGES.guildEvent.configureKvkNoConfig(guildId));
	}
}

export class GuildEventManager {
	// `report` defaults to the interaction's own reply; /events kvk-season passes the edit of
	// its prompt, which posts in 🛠️server-config (2026-10 item 257 Phase 5).
	static async configureKvKSeason(interaction: RepliableInteraction, input: IKvKSeasonInput, report: KvKSeasonReport = (answer) => interaction.editReply(answer)): Promise<void> {
		try {
			const guildId = interaction.guildId!;

			// read the announcements channel once for the reply footer. the
			// event rows themselves do not store a channelId anymore, that
			// would freeze the channel into stale data if the admin later
			// reconfigures the home base. ReminderJob reads GuildConfig fresh
			// every tick.
			const config = await guildConfigStore.findByGuildId(guildId);
			const announcementsChannelId = config?.announcementsChannelId ?? "";

			// ── the guild's KvK timeline ───────────────────────────
			// The copy is made on first use and keeps the preset's four anchors (its anchor set
			// is locked), so the command's four inputs always fit; an admin's edits to its
			// entries are honored.
			const timeline = await findOrCopyPreset(guildId, KVK_SEASON_PRESET_KEY);
			const anchors = kvkSeasonAnchors(input);
			// The same start check the dashboard runs, before anything is written: the copy may
			// have changed since the command checked its dates.
			const conflicts = kvkSeasonConflicts(timeline, anchors);
			if (conflicts.length > 0) {
				await report({ content: `${rokCommanderCopy.configureReminders.dateConflictsHeader}\n${rokCommanderCopy.configureReminders.bulletList(conflicts)}` });
				return;
			}
			// The copy's own end decides when the events archive; the stored season end and the
			// report follow it, so all three agree even when an admin moved the copy's end.
			const endsAt = endOf(timeline, anchors);
			const seasonEnd = endsAt ?? input.seasonEnd;
			await persistSeasonEnd(guildId, Boolean(config), seasonEnd);

			// ── replace prior season events (A8) ───────────────────
			// Servers mid season made their KvK events before any timeline run existed, so a
			// run cannot name them. Soft delete every active event with a KvK name AND a season
			// end (streamer events leave seasonEnd null, so they are never touched), EXCEPT the
			// events of the copy's running start: the engine retires those only once the new set
			// exists, so a failed restart leaves the season running. Failures are logged and
			// skipped: a stale duplicate is less harmful than failing to configure the new season.
			const running = await timelineStore.findRunningRun(guildId, timeline.timelineId);
			const keptByRun = new Set(running?.eventIds ?? []);
			const existingForGuild = await eventStore.findByGuildId(guildId);
			const priorKvkEvents = existingForGuild.filter((e) => KVK_EVENT_NAMES.has(e.name) && e.seasonEnd !== null && !keptByRun.has(e.eventId));
			for (const prior of priorKvkEvents) {
				try {
					await eventStore.deleteInGuild(prior.eventId, guildId);
				} catch (deleteError) {
					console.warn(LOG_MESSAGES.guildEvent.priorKvkDeleteFailed(guildId, prior.eventId), deleteError);
				}
			}

			// The engine refreshes the schedule board after the start.
			await startTimeline({ guildId, timeline, anchors, endsAt, prepStepsOverride: input.customChecklist, client: interaction.client });

			await report({
				content: rokCommanderCopy.responses.kvkConfigured(
					Math.floor(seasonEnd.getTime() / 1000),
					announcementsChannelId
				),
			});

			adminLog.emitFor(interaction, guildId, "event.create", { subject: setupCopy.adminLog.kvkSeason, detail: setupCopy.adminLog.created });
		} catch (error) {
			console.error(LOG_MESSAGES.guildEvent.configureKvkFailed, error);
			await report({
				content: rokCommanderCopy.responses.kvkConfigureFailed,
			});
		}
	}
}
