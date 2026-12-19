import type { RepliableInteraction } from "discord.js";
import { eventStore } from "@db/stores/eventStore.js";
import { guildConfigStore } from "@db/stores/guildConfigStore.js";
import { rokCommanderCopy } from "@base/copy/packs/rok-commander.pack.js";
import { LOG_MESSAGES } from "@base/constants/log-messages.js";
import { adminLog } from "@features/setup/adminLog.js";
import { setupCopy } from "@features/setup/setupCopy.js";
import { startTimeline } from "@features/timelines/timelineEngine.js";
import { endOf } from "@features/timelines/timelineValidation.js";
import { findOrCopyPreset } from "@features/timelines/presets/index.js";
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

/** Where configureKvKSeason's one result line goes: the caller's prompt, or the interaction's own reply. */
export type KvKSeasonReport = (answer: { content: string }) => Promise<unknown>;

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

			// ── persist the canonical KvK season end ──────────────────
			// What:  write input.seasonEnd to GuildConfig.kvkSeasonEnd so the
			//        dashboard can derive it when an admin opts new events into
			//        KvK mode. Single source of truth per guild.
			// Who:   read by the events route (POST /api/events) when
			//        announcementType is "kvk", and by the health endpoint that
			//        the EventCreatePage hits to enable / disable the KvK
			//        toggle.
			// When:  every /events kvk-season invocation overwrites this so
			//        rerunning the slash command rolls the season forward in a
			//        single transaction with the new event rows below.
			// Where: GuildConfig is created during /setup (autoSetup), so the
			//        update path here always finds an existing row. If config
			//        is missing we still proceed with event creation, the
			//        rest of the slash command was already tolerant of that
			//        edge, but log it so the field gap is visible.
			// How:   fire and forget at this point would race with the dashboard
			//        reading the value moments later. Awaiting the update keeps
			//        the slash command response and the cached value in lock
			//        step.
			if (config) {
				await guildConfigStore.update(guildId, { kvkSeasonEnd: input.seasonEnd });
			} else {
				console.warn(LOG_MESSAGES.guildEvent.configureKvkNoConfig(guildId));
			}

			// ── replace prior season events (A8) ───────────────────
			// Servers mid season made their KvK events before any timeline run existed, so a
			// run cannot name them. Soft delete every active event with a KvK name AND a season
			// end (streamer events leave seasonEnd null, so they are never touched); the start
			// below then retires whatever its own last run made. Failures are logged and skipped:
			// a stale duplicate is less harmful than failing to configure the new season.
			const existingForGuild = await eventStore.findByGuildId(guildId);
			const priorKvkEvents = existingForGuild.filter((e) => KVK_EVENT_NAMES.has(e.name) && e.seasonEnd !== null);
			for (const prior of priorKvkEvents) {
				try {
					await eventStore.deleteInGuild(prior.eventId, guildId);
				} catch (deleteError) {
					console.warn(LOG_MESSAGES.guildEvent.priorKvkDeleteFailed(guildId, prior.eventId), deleteError);
				}
			}

			// ── start the guild's KvK timeline ─────────────────────
			// The copy is made on first use and keeps the preset's four anchors (its anchor set
			// is locked), so the command's four inputs always fit; an admin's edits to its
			// entries are honored. The engine refreshes the schedule board after the start.
			const timeline = await findOrCopyPreset(guildId, KVK_SEASON_PRESET_KEY);
			const anchors = {
				[KVK_ANCHORS.ruins]: input.ruinsFirst,
				[KVK_ANCHORS.altar]: input.altarFirst,
				[KVK_ANCHORS.kau]: input.kauEasy,
				[KVK_ANCHORS.seasonEnd]: input.seasonEnd,
			};
			await startTimeline({ guildId, timeline, anchors, endsAt: endOf(timeline, anchors), prepStepsOverride: input.customChecklist, client: interaction.client });

			await report({
				content: rokCommanderCopy.responses.kvkConfigured(
					Math.floor(input.seasonEnd.getTime() / 1000),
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
