import { DiscordAPIError, RESTJSONErrorCodes, type Client, type User } from "discord.js";
import { BOT_CONSTANTS } from "@base/constants/BOT_CONSTANTS.js";
import { guildConfigStore } from "@db/stores/guildConfigStore.js";
import { networkBanStore } from "@db/stores/networkBanStore.js";
import { isGuildBanned, isUserBanned, type NetworkGuildConfig } from "@features/game-rooms/networkRules.js";
import { eligibleServers, rankServers, readServerBoardInputs } from "./serverRatings.js";

// ── tournamentEligibility (2026-12 item 270, the January 23 hold em tournament) ──
// What:  answers whether one Discord member may enter a Tournament Arc bracket whose host
//        gated it to rated servers: the member must wear and show the tag of a server that
//        stands in the unsliced all games server ranking, which means at least
//        SERVER_BOARD_MIN_MEMBERS consenting rated wearers in at least one rated game.
// Who:   api/routes/tournamentEligibility.routes.ts, called by nexious-server's
//        checkServerEligibility.ts when a gated entrant joins through Discord.
// Does NOT: write anything, keep a second eligibility rule (it ranks through the same
//        serverRatings read the server board uses), or log the member's id.
//
// ⚠️ TWO SPEEDS ON PURPOSE. The member's own tag, the network bans and the network configs are
// read fresh on every call, so a member who just put a tag on or a server just banned is
// judged as it stands. The ranked server set is memoized for
// NETWORK.TOURNAMENT_ELIGIBILITY_CACHE_MS, because building it reads every consenting rated
// player's tag (one Discord read each when uncached), which can pass the platform's 5 second
// ceiling and would fail every join closed.

const NETWORK = BOT_CONSTANTS.NETWORK;

/** A server that stands in the all games ranking: the set the memo holds. */
interface RatedGuild {
	guildId: string;
	name: string;
	tag: string | null;
}

/** The answer for one member: eligible with the server name and tag the bracket shows, or not. */
export type TournamentEligibility = { eligible: true; guildName: string; tag: string } | { eligible: false };

const NOT_ELIGIBLE: TournamentEligibility = { eligible: false };

// ── the ranked server memo ────────────────────────────────────────────
let ratedGuildsMemo: { expiresAt: number; guilds: ReadonlyMap<string, RatedGuild> } | null = null;
// The read under way, shared by every call that arrives while it runs, so a burst of joins at
// registration open costs one ranking read rather than one each.
let ratedGuildsInFlight: Promise<ReadonlyMap<string, RatedGuild>> | null = null;

async function buildRatedGuilds(client: Client): Promise<ReadonlyMap<string, RatedGuild>> {
	const inputs = await readServerBoardInputs(client);
	// Unsliced and across every game (null): "meets the server board minimum" is a row in the
	// full ranking, never a place in the top SERVER_BOARD_SIZE (AFK decision 2026-12-11).
	const rows = inputs ? rankServers(inputs.servers, inputs.wearers, inputs.ratings, null) : [];
	return new Map(rows.map((row) => [row.guildId, { guildId: row.guildId, name: row.name, tag: row.tag }]));
}

/** The servers in the all games ranking, from the memo while it is fresh. A failed read is never memoized. */
export async function readRatedGuilds(client: Client): Promise<ReadonlyMap<string, RatedGuild>> {
	if (ratedGuildsMemo && ratedGuildsMemo.expiresAt > Date.now()) return ratedGuildsMemo.guilds;
	if (ratedGuildsInFlight) return ratedGuildsInFlight;
	ratedGuildsInFlight = buildRatedGuilds(client)
		.then((guilds) => {
			ratedGuildsMemo = { expiresAt: Date.now() + NETWORK.TOURNAMENT_ELIGIBILITY_CACHE_MS, guilds };
			return guilds;
		})
		.finally(() => {
			ratedGuildsInFlight = null;
		});
	return ratedGuildsInFlight;
}

/** Forgets the memo. For tests, which each start from an empty process. */
export function resetRatedGuildsMemo(): void {
	ratedGuildsMemo = null;
	ratedGuildsInFlight = null;
}

// ── the check ─────────────────────────────────────────────────────────
// The entrant, read fresh, or null when Discord answers Unknown User (10013): a deleted account
// can never wear a tag, so it is refused rather than answered 500, which the platform reads as
// "try again" forever. Every other failure is thrown, so a transient error still fails closed.
async function fetchEntrant(client: Client, discordUserId: string): Promise<User | null> {
	try {
		// force: the cached user may carry the tag the member wore before they changed it.
		return await client.users.fetch(discordUserId, { force: true });
	}
	catch (error) {
		if (error instanceof DiscordAPIError && error.code === RESTJSONErrorCodes.UnknownUser) return null;
		throw error;
	}
}

/**
 * Whether `discordUserId` may enter a rated server gated tournament, in this order:
 * ① the member, the bans and the network configs, read fresh; ② a network banned member is
 * refused; ③ a member showing no server tag is refused; ④ a tag of a server off the network,
 * without GUILD_TAGS or banned is refused; ⑤ only a server in the memoized ranking is eligible.
 * An account Discord says does not exist is refused. Throws when Discord or the database cannot
 * otherwise be read, so the route answers 500 and the platform fails the join closed rather than
 * calling a readable member ineligible.
 */
export async function checkTournamentEligibility(client: Client, discordUserId: string): Promise<TournamentEligibility> {
	const [member, configs, bans] = await Promise.all([
		fetchEntrant(client, discordUserId),
		guildConfigStore.findNetworkBoardConfigs() as Promise<NetworkGuildConfig[]>,
		networkBanStore.findAll(),
	]);
	if (!member || isUserBanned(bans, discordUserId)) return NOT_ELIGIBLE;

	// A hidden tag (identityEnabled false) earns no server points on the board either, and a
	// tag without its text would put an empty label on the public bracket.
	const identity = member.primaryGuild;
	if (!identity?.identityEnabled || !identity.identityGuildId || !identity.tag) return NOT_ELIGIBLE;

	const server = eligibleServers(client, configs, (guildId) => isGuildBanned(bans, guildId)).find((candidate) => candidate.guildId === identity.identityGuildId);
	if (!server) return NOT_ELIGIBLE;

	const rated = await readRatedGuilds(client);
	if (!rated.has(server.guildId)) return NOT_ELIGIBLE;
	return { eligible: true, guildName: server.name, tag: identity.tag };
}
