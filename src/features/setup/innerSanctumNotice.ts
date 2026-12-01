import type { Guild, MessageCreateOptions } from "discord.js";
import { botLogStore } from "@db/stores/botLogStore.js";
import { sendableChannel } from "@utils/cardMessage.js";

// ── innerSanctumNotice ──────────────────────────────────────────────────────
// What:  the one way Dero posts an admin notice in a server's 🔒inner-sanctum (the stored
//        GuildConfig.adminChannelId) and says how it went (2026-11 item 369). It decides nothing
//        about WHAT to say; the caller hands it the embeds.
// Who:   setup/OnboardingCheck.ts (the Onboarding heads up, once per server) and
//        community/configureOnboarding.ts (the notice after every successful Configure
//        Onboarding write). The older one time posts (CommunityGatingAnnouncement.ts,
//        postFeatureAnnouncement.ts and the ad hoc inner-sanctum posters) are not on it yet;
//        TECH_DEBT part 8 records that migration.
// When:  in place of a server owner DM. The owner's rule is that a notice an admin can act on
//        belongs in the server, where every admin reads it, and a DM is only for when the
//        owner must act and no channel reaches them (utils/directMessage.ts OWNER_DM_KINDS).
// Where: built on utils/cardMessage.ts sendableChannel, the shared never throwing channel
//        lookup, so a channel that is gone or is not a text channel reads the same here as it
//        does for every card.
// How:   ① with an onceKey, answer already-posted when BotLog holds it; ② a missing
//        adminChannelId or an unreachable channel answers deferred and logs nothing, so the
//        call after the repair sweep restores the channel posts; ③ post with every mention
//        parsed out; ④ write the onceKey only after Discord took the post. Never throws.

/** What one call did, for the caller's audit row and the tests. */
export type InnerSanctumNoticeOutcome = "posted" | "already-posted" | "deferred" | "failed";

/** The stored GuildConfig field this module reads. */
export interface IInnerSanctumConfig {
	adminChannelId?: string | null;
}

/** The post itself, and the BotLog key that makes it once per server when given. */
export interface IInnerSanctumNotice {
	embeds: NonNullable<MessageCreateOptions["embeds"]>;
	onceKey?: string;
	/** Ids and codes for the onceKey row; never a name a person typed. */
	onceMetadata?: Record<string, unknown>;
}

/** Post `notice` in the guild's 🔒inner-sanctum. Never throws. */
export async function postInnerSanctumNotice(guild: Guild, stored: IInnerSanctumConfig | null, notice: IInnerSanctumNotice): Promise<InnerSanctumNoticeOutcome> {
	const { onceKey } = notice;
	try {
		if (onceKey && (await botLogStore.has(guild.id, onceKey))) return "already-posted";

		const adminChannelId = stored?.adminChannelId;
		if (!adminChannelId) return "deferred";
		const channel = await sendableChannel(guild.client, adminChannelId);
		if (!channel) return "deferred";

		// The notices name categories and settings, never a member, but nothing Dero posts here
		// may notify anyone, so every mention kind is parsed out.
		await channel.send({ embeds: notice.embeds, allowedMentions: { parse: [] } });
	} catch (error) {
		console.warn(`[inner-sanctum] a notice for guild ${guild.id} could not be posted`, error instanceof Error ? error.name : "unknown");
		return "failed";
	}

	// The post landed. A failed key write is only logged: the post is already in front of the
	// admins, and the worst a missing key costs is one repeat on a later call.
	if (onceKey) {
		await botLogStore.log(guild.id, onceKey, { ...notice.onceMetadata, outcome: "posted" }).catch((error: unknown) => {
			console.warn(`[inner-sanctum] the ${onceKey} record for guild ${guild.id} could not be written`, error);
		});
	}
	return "posted";
}
