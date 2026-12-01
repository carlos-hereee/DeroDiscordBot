import type { Guild } from "discord.js";
import { guildConfigStore } from "@db/stores/guildConfigStore.js";
import { getPluginCopy } from "@base/copy/getCopy.js";
import { botInviteLink } from "@utils/config.js";
import { sendOwnerDirectMessage, type DirectMessageOutcome } from "@utils/directMessage.js";

// ── the auto leave DM (2026-11 item 369) ────────────────────────────────────
// What:  the one DM Dero sends a server owner before leaving a server it could not build in,
//        and the leave that follows it on the boot sweep's Missing Permissions path. It
//        decides nothing about WHETHER to leave; its callers do.
// Who:   GuildSetupManager.executeAutoLeave (the permissions grace period ran out) and
//        main.ts's ClientReady homebase sweep (a build refused with Discord 50013).
// Why:   both paths once wrote their own DM, one of them with a personal contact handle and
//        an invite URL built inline. One copy entry (setup.autoLeaveDm in both packs) and the
//        one install URL (utils/config.ts botInviteLink) keep the two from drifting again.
// How:   reads the stored row for the guild's pack voice, the default pack when none exists,
//        and sends through sendOwnerDirectMessage. Never throws.

/** DM the owner why Dero is leaving and how to bring it back. Never throws. */
export async function sendAutoLeaveDirectMessage(guild: Guild): Promise<DirectMessageOutcome> {
	const stored = await guildConfigStore.findByGuildId(guild.id).catch(() => null);
	const content = getPluginCopy(stored).setup.autoLeaveDm(guild.name, botInviteLink);
	return sendOwnerDirectMessage(guild, "auto-leave", { content, allowedMentions: { parse: [] } });
}

/**
 * The boot sweep's 50013 path: tell the owner, then leave whatever the DM did, because a
 * server Dero cannot build in fails the same way every boot until it leaves. Never throws.
 */
export async function leaveUnbuildableGuild(guild: Guild): Promise<void> {
	await sendAutoLeaveDirectMessage(guild);
	try {
		await guild.leave();
		console.warn(`[auto-leave] left guild ${guild.id} due to 50013 Missing Permissions during autoSetup. Re-invite with Administrator scope to recover.`);
	} catch (leaveError) {
		console.error(`[auto-leave] failed to leave guild ${guild.id}`, leaveError);
	}
}
