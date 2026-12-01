import { DiscordAPIError, RESTJSONErrorCodes, type Client, type Guild, type MessageCreateOptions } from "discord.js";

// ── Dero's direct message dispatcher (2026-11 item 283 Phase 4) ──
// What:  sends one DM to one Discord user by id and says how it went, without throwing.
// Who:   the Creator Lab DMs (api/routes/creatorLab.routes.ts), the due reminders and, through
//        sendOwnerDirectMessage below, every DM Dero sends a SERVER OWNER. The outage watcher and
//        the weekly digest DM through their own older code; they are left as they are.
// Why:   a DM can fail for a reason that is the user's choice (DMs closed, or they share no server
//        with Dero any more), which the caller reports differently from an outage. Discord answers
//        that with error 50007; an unknown user is 10013.
// Never: logs the message, which can carry a creator's analysis.

export type DirectMessageOutcome = "sent" | "closed" | "failed";

const CLOSED_CODES = new Set<number>([RESTJSONErrorCodes.CannotSendMessagesToThisUser, RESTJSONErrorCodes.UnknownUser]);

export async function sendDirectMessage(client: Client, userId: string, message: MessageCreateOptions): Promise<DirectMessageOutcome> {
	try {
		const user = await client.users.fetch(userId);
		await user.send(message);
		return "sent";
	}
	catch (error) {
		if (error instanceof DiscordAPIError && typeof error.code === "number" && CLOSED_CODES.has(error.code)) return "closed";
		console.warn("[directMessage] a DM could not be sent", error instanceof Error ? error.name : "unknown");
		return "failed";
	}
}

// ── the server owner DM gate (2026-11 item 369) ──
// The owner's rule: Dero DMs a server owner only when the owner must act and no channel reaches
// them yet (the install welcome, a pairing code), or when Dero is about to leave the server.
// Everything else posts in 🔒inner-sanctum (features/setup/innerSanctumNotice.ts). Every server
// owner DM in src goes through sendOwnerDirectMessage with one of these kinds, and
// ownerDirectMessages.test.ts fails on any other owner send, so a new kind is a deliberate edit
// here, never a quiet owner.send somewhere else.

/** The only reasons Dero may DM a server owner. Order is pinned by ownerDirectMessages.test.ts. */
export const OWNER_DM_KINDS = ["install-welcome", "pairing-code", "auto-leave"] as const;

export type OwnerDmKind = (typeof OWNER_DM_KINDS)[number];

/**
 * DM the owner of `guild` for one of the allowed kinds, through sendDirectMessage, and say how it
 * went. Never throws. The kind names the reason in the console line of a DM that did not land.
 */
export async function sendOwnerDirectMessage(guild: Guild, kind: OwnerDmKind, message: MessageCreateOptions): Promise<DirectMessageOutcome> {
	const outcome = await sendDirectMessage(guild.client, guild.ownerId, message);
	if (outcome !== "sent") console.warn(`[directMessage] the ${kind} DM for guild ${guild.id} was ${outcome}`);
	return outcome;
}
