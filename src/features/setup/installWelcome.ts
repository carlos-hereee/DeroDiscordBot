import type { Client, Guild, Snowflake } from "discord.js";
import { guildConfigStore } from "@db/stores/guildConfigStore.js";
import { botLogStore } from "@db/stores/botLogStore.js";
import { pendingPairingStore } from "@db/stores/pendingPairingStore.js";
import { BOT_LOG_EVENTS } from "@base/constants/BOT_LOG_EVENTS.js";
import { arrivalEmbed, pairingCodeEmbed } from "@utils/embedBuilder.js";
import { sendOwnerDirectMessage, type DirectMessageOutcome } from "@utils/directMessage.js";

// ── the install welcome and the re-invite pairing code (2026-11 item 369) ──
// What:  the two DMs Dero sends a server owner when it joins: on first install ONE DM, the
//        welcome (with the clickable /setup chip and the 🔒inner-sanctum Set up Dero pointer)
//        and the pairing code as two embeds; on any later join, the pairing code alone. Also
//        resolves the /setup chip. It does NOT build channels, run setup, or retry a DM.
// Who:   main.ts, from the GuildCreate handler (both branches) and the ClientReady homebase
//        sweep's "built" branch. Every send goes through utils/directMessage.ts
//        sendOwnerDirectMessage, the one owner DM gate.
// When:  the welcome at most once per server for good: INTRO_DM_SENT is read before the send
//        and written only after Discord accepted the DM. A closed DM writes nothing, and no
//        boot sweep walks guilds to retry it (the setup invitation backfill that did is gone).
// How:   the /setup chip is Discord's `</setup:id>` mention, which needs the id Discord
//        assigned the command at registration. Production registers it globally and dev per
//        guild (deploy-commands.ts), so the global list is asked first and the guild's own list
//        second; with no id the DM says `/setup` typed out. Every failure is logged and
//        swallowed: /setup works whether or not a DM ever lands.

// ── constants ──────────────────────────────────────────────────────────────

const SETUP_COMMAND_NAME = "setup";
// What the welcome says in place of the chip when no command id resolves: the command typed
// out, which still tells the owner exactly what to run.
const PLAIN_SETUP_MENTION = "`/setup`";

/** What sendInstallWelcome did: a DM outcome, or why it sent nothing. */
export type InstallWelcomeOutcome = DirectMessageOutcome | "already-welcomed" | "in-flight" | "error";

// ── command id cache ───────────────────────────────────────────────────────
// Only the GLOBAL id is cached: a guild registered id differs per guild, and a dev process
// asks it at most once per guild.
const globalCommandIds = new Map<string, Snowflake>();
// Whether the one global fetch has already run. Without it a dev process, whose global list is
// empty, would refetch it for every guild the boot sweep builds.
let globalCommandsFetched = false;
// Guild ids whose welcome is being sent right now (see sendInstallWelcome).
const welcomesInFlight = new Set<string>();

/** Test seam: forget the cached ids so each test starts cold. */
export function _resetSetupCommandIdCache(): void {
	globalCommandIds.clear();
	globalCommandsFetched = false;
}

/**
 * Resolve the id Discord assigned the /setup command: the global cache, then one global fetch
 * per process, then the guild's own commands (dev registration). Null when /setup is
 * registered nowhere this bot can see.
 */
export async function fetchSetupCommandId(client: Client, guild?: Guild): Promise<Snowflake | null> {
	const cached = globalCommandIds.get(SETUP_COMMAND_NAME);
	if (cached) return cached;

	const globalId = await findGlobalSetupCommandId(client);
	if (globalId) {
		globalCommandIds.set(SETUP_COMMAND_NAME, globalId);
		return globalId;
	}
	if (!guild) return null;
	return findGuildSetupCommandId(guild);
}

/** The clickable chip Discord renders for a slash command: `</setup:id>`. */
export function formatSetupMention(appCommandId: Snowflake): string {
	return `</${SETUP_COMMAND_NAME}:${appCommandId}>`;
}

/** The /setup chip for `guild`, or the plain `/setup` fallback. Never throws. */
export async function resolveSetupMention(client: Client, guild: Guild): Promise<string> {
	const commandId = await fetchSetupCommandId(client, guild).catch((error: unknown) => {
		console.warn(`[install-welcome] could not read the /setup command id for guild ${guild.id}`, error);
		return null;
	});
	if (commandId) return formatSetupMention(commandId);
	console.warn(`[install-welcome] /setup is not registered where guild ${guild.id} can see it; the welcome says it typed out`);
	return PLAIN_SETUP_MENTION;
}

/**
 * The DM for a GuildCreate on a server whose row is missing or never finished setup: the
 * welcome when this server never had it, else the pairing code alone (2026-11 item 369 D2: any
 * join after the welcome gets the code only, set up or not). Never throws.
 */
export async function greetOwnerOnJoin(guild: Guild, client: Client): Promise<void> {
	const welcomed = await botLogStore.has(guild.id, BOT_LOG_EVENTS.INTRO_DM_SENT).catch((error: unknown) => {
		console.warn(`[install-welcome] could not read the welcome record for guild ${guild.id}`, error);
		return null;
	});
	// An unreadable record sends nothing rather than guess: a second welcome is the noise this
	// module exists to stop, and /dero plan issues a code on demand.
	if (welcomed === null) return;
	if (welcomed) {
		await sendReinvitePairingCode(guild);
		return;
	}
	await sendInstallWelcome(guild, client);
}

/**
 * The one install welcome DM: the welcome and the pairing code as two embeds, once per server.
 * Writes INTRO_DM_SENT, and PAIRING_CODE_SENT when the code rode along, only on a DM Discord
 * accepted. Never throws.
 */
export async function sendInstallWelcome(guild: Guild, client: Client): Promise<InstallWelcomeOutcome> {
	// A guild joined while the ClientReady sweep is walking the cache reaches this from both
	// callers at once, and both would read INTRO_DM_SENT as unset. One send per guild at a time
	// closes that window inside this process.
	if (welcomesInFlight.has(guild.id)) return "in-flight";
	welcomesInFlight.add(guild.id);
	try {
		if (await botLogStore.has(guild.id, BOT_LOG_EVENTS.INTRO_DM_SENT)) return "already-welcomed";

		// A first GuildCreate can arrive before autoSetup has written a row; both embeds then
		// read the kingdom pack, which is every new guild's default.
		const stored = await guildConfigStore.findByGuildId(guild.id);
		const setupMention = await resolveSetupMention(client, guild);
		const pairingCode = await issuePairingCode(guild);
		const embeds = [arrivalEmbed(guild.name, guild.ownerId, setupMention, stored)];
		if (pairingCode) embeds.push(pairingCodeEmbed(pairingCode, stored));

		// The chip is a command mention and the greeting names the owner, but nothing in this
		// DM may notify anyone, so every mention kind is parsed out.
		const outcome = await sendOwnerDirectMessage(guild, "install-welcome", { embeds, allowedMentions: { parse: [] } });
		if (outcome !== "sent") return outcome;

		await botLogStore.log(guild.id, BOT_LOG_EVENTS.INTRO_DM_SENT, { ownerId: guild.ownerId });
		if (pairingCode) await botLogStore.log(guild.id, BOT_LOG_EVENTS.PAIRING_CODE_SENT, { ownerId: guild.ownerId });
		return "sent";
	} catch (error) {
		// The record read, the row read or a record write failed. Nothing to record it in, so
		// the console is the record.
		console.warn(`[install-welcome] the welcome for guild ${guild.id} failed before it could be recorded`, error);
		return "error";
	} finally {
		welcomesInFlight.delete(guild.id);
	}
}

/**
 * The re-invite DM: the pairing code embed alone, so an owner following the dashboard's claim
 * instruction gets a fresh code. Writes PAIRING_CODE_SENT only on a DM Discord accepted, so the
 * funnel counts delivered codes. Never throws.
 */
export async function sendReinvitePairingCode(guild: Guild): Promise<DirectMessageOutcome | "error"> {
	try {
		const pairingCode = await pendingPairingStore.issue(guild.id, guild.ownerId);
		const stored = await guildConfigStore.findByGuildId(guild.id);
		const outcome = await sendOwnerDirectMessage(guild, "pairing-code", { embeds: [pairingCodeEmbed(pairingCode, stored)], allowedMentions: { parse: [] } });
		if (outcome === "sent") await botLogStore.log(guild.id, BOT_LOG_EVENTS.PAIRING_CODE_SENT, { ownerId: guild.ownerId });
		return outcome;
	} catch (error) {
		console.warn(`[install-welcome] the pairing code DM for guild ${guild.id} failed`, error);
		return "error";
	}
}

// ── helpers ────────────────────────────────────────────────────────────────

// A code that cannot be issued leaves the welcome to go alone: the welcome is the part the
// owner needs to start, and /dero plan issues a code on demand.
async function issuePairingCode(guild: Guild): Promise<string | null> {
	try {
		return await pendingPairingStore.issue(guild.id, guild.ownerId);
	} catch (error) {
		console.warn(`[install-welcome] could not issue a pairing code for guild ${guild.id}`, error);
		return null;
	}
}

async function findGlobalSetupCommandId(client: Client): Promise<Snowflake | null> {
	const commands = client.application?.commands;
	if (!commands) return null;
	const fromCache = commands.cache.find((command) => command.name === SETUP_COMMAND_NAME);
	if (fromCache) return fromCache.id;
	if (globalCommandsFetched) return null;
	globalCommandsFetched = true;
	const fetched = await commands.fetch();
	return fetched.find((command) => command.name === SETUP_COMMAND_NAME)?.id ?? null;
}

async function findGuildSetupCommandId(guild: Guild): Promise<Snowflake | null> {
	const fromCache = guild.commands.cache.find((command) => command.name === SETUP_COMMAND_NAME);
	if (fromCache) return fromCache.id;
	const fetched = await guild.commands.fetch();
	return fetched.find((command) => command.name === SETUP_COMMAND_NAME)?.id ?? null;
}
