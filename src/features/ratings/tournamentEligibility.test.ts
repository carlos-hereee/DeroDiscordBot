import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { DiscordAPIError, RESTJSONErrorCodes, type Client } from "discord.js";

const mocks = vi.hoisted(() => ({
	findNetworkBoardConfigs: vi.fn(),
	findAllBans: vi.fn(),
	allConsenting: vi.fn(),
	ratingsOf: vi.fn(),
}));

vi.mock("@db/stores/guildConfigStore.js", () => ({ guildConfigStore: { findNetworkBoardConfigs: mocks.findNetworkBoardConfigs } }));
vi.mock("@db/stores/networkBanStore.js", () => ({ networkBanStore: { findAll: mocks.findAllBans } }));
vi.mock("@db/stores/networkConsentStore.js", () => ({ networkConsentStore: { allConsentingUserIds: mocks.allConsenting } }));
vi.mock("@db/stores/playerRatingStore.js", () => ({ playerRatingStore: { findForPlayersInAllGames: mocks.ratingsOf } }));

import { checkTournamentEligibility, resetRatedGuildsMemo } from "./tournamentEligibility.js";
import { BOT_CONSTANTS } from "@base/constants/BOT_CONSTANTS.js";

// ── Tournament Arc eligibility (2026-12 item 270) ─────────────────────────
// The owner's rule, read through the real server ratings: an entrant is eligible only while they
// show the tag of a server on the network, with GUILD_TAGS, not banned, standing in the unsliced
// all games ranking (at least SERVER_BOARD_MIN_MEMBERS consenting rated wearers), and only while
// they are not banned themselves. The ranked set is memoized for a named TTL; the entrant is not.

const MIN = BOT_CONSTANTS.NETWORK.SERVER_BOARD_MIN_MEMBERS;
const TTL = BOT_CONSTANTS.NETWORK.TOURNAMENT_ELIGIBILITY_CACHE_MS;
const RATED_GUILD = "500000000000000001";
const SMALL_GUILD = "500000000000000002";
const OFF_NETWORK_GUILD = "500000000000000003";
const ENTRANT = "100000000000000009";

interface Identity {
	identityEnabled: boolean;
	identityGuildId: string | null;
	tag: string | null;
}

const showing = (guildId: string, tag = "KING"): Identity => ({ identityEnabled: true, identityGuildId: guildId, tag });

// The wearers who rank a server: `count` consenting, rated players showing its tag.
const wearerIds = (guildId: string, count: number): string[] => Array.from({ length: count }, (_unused, index) => `${guildId}-${index}`);

// A DiscordAPIError carrying only its code, the one field the check reads.
const discordError = (code: number): DiscordAPIError => Object.assign(Object.create(DiscordAPIError.prototype) as DiscordAPIError, { code });

function fakeClient(entrant: Identity | null | DiscordAPIError): { client: Client; fetchUser: ReturnType<typeof vi.fn> } {
	const cache = new Map<string, { primaryGuild: Identity }>();
	for (const userId of wearerIds(RATED_GUILD, MIN)) cache.set(userId, { primaryGuild: showing(RATED_GUILD) });
	for (const userId of wearerIds(SMALL_GUILD, MIN - 1)) cache.set(userId, { primaryGuild: showing(SMALL_GUILD) });
	const guilds = new Map([
		[RATED_GUILD, { id: RATED_GUILD, name: "Rated Kingdom", features: ["GUILD_TAGS"] }],
		[SMALL_GUILD, { id: SMALL_GUILD, name: "Small Kingdom", features: ["GUILD_TAGS"] }],
	]);
	const fetchUser = vi.fn(async () => {
		if (entrant instanceof DiscordAPIError) throw entrant;
		if (!entrant) throw new Error("gateway timeout");
		return { primaryGuild: entrant };
	});
	const client = { users: { cache, fetch: fetchUser }, guilds: { cache: guilds } } as unknown as Client;
	return { client, fetchUser };
}

beforeEach(() => {
	vi.clearAllMocks();
	resetRatedGuildsMemo();
	mocks.findNetworkBoardConfigs.mockResolvedValue([
		{ guildId: RATED_GUILD, challengeReach: "network" },
		{ guildId: SMALL_GUILD, challengeReach: "network" },
		{ guildId: OFF_NETWORK_GUILD, challengeReach: "network" },
	]);
	mocks.findAllBans.mockResolvedValue([]);
	const players = [...wearerIds(RATED_GUILD, MIN), ...wearerIds(SMALL_GUILD, MIN - 1)];
	mocks.allConsenting.mockResolvedValue(players);
	mocks.ratingsOf.mockResolvedValue(players.map((userId) => ({ userId, game: "holdem", displayRating: 1100 })));
});

afterEach(() => {
	vi.useRealTimers();
});

describe("checkTournamentEligibility", () => {
	it("admits an entrant showing a rated server's tag, with the server's name and their tag", async () => {
		const { client, fetchUser } = fakeClient(showing(RATED_GUILD, "KING"));

		await expect(checkTournamentEligibility(client, ENTRANT)).resolves.toEqual({ eligible: true, guildName: "Rated Kingdom", tag: "KING" });
		expect(fetchUser).toHaveBeenCalledWith(ENTRANT, { force: true });
	});

	it("refuses an entrant who shows no tag, a hidden tag or a tag with no text", async () => {
		for (const identity of [null, { identityEnabled: false, identityGuildId: RATED_GUILD, tag: "KING" }, { identityEnabled: true, identityGuildId: RATED_GUILD, tag: null }]) {
			const entrant = identity ?? { identityEnabled: false, identityGuildId: null, tag: null };
			await expect(checkTournamentEligibility(fakeClient(entrant).client, ENTRANT)).resolves.toEqual({ eligible: false });
		}
	});

	it("refuses a tag of a server outside eligibleServers, before any rating is read", async () => {
		await expect(checkTournamentEligibility(fakeClient(showing(OFF_NETWORK_GUILD)).client, ENTRANT)).resolves.toEqual({ eligible: false });
		expect(mocks.ratingsOf).not.toHaveBeenCalled();
	});

	it("refuses a server below the minimum of rated, consenting wearers", async () => {
		await expect(checkTournamentEligibility(fakeClient(showing(SMALL_GUILD)).client, ENTRANT)).resolves.toEqual({ eligible: false });
	});

	it("refuses a server banned from the network", async () => {
		mocks.findAllBans.mockResolvedValue([{ kind: "guild", targetId: RATED_GUILD }]);

		await expect(checkTournamentEligibility(fakeClient(showing(RATED_GUILD)).client, ENTRANT)).resolves.toEqual({ eligible: false });
	});

	it("refuses an entrant banned from the network, whatever tag they show", async () => {
		mocks.findAllBans.mockResolvedValue([{ kind: "user", targetId: ENTRANT }]);

		await expect(checkTournamentEligibility(fakeClient(showing(RATED_GUILD)).client, ENTRANT)).resolves.toEqual({ eligible: false });
	});

	it("throws when Discord cannot read the entrant, so the platform fails the join closed", async () => {
		await expect(checkTournamentEligibility(fakeClient(null).client, ENTRANT)).rejects.toThrow();
	});

	it("refuses an account Discord says does not exist (Unknown User) rather than failing every retry", async () => {
		await expect(checkTournamentEligibility(fakeClient(discordError(RESTJSONErrorCodes.UnknownUser)).client, ENTRANT)).resolves.toEqual({ eligible: false });
	});

	it("still throws any other Discord error, so a transient one fails the join closed", async () => {
		await expect(checkTournamentEligibility(fakeClient(discordError(RESTJSONErrorCodes.MaximumNumberOfGuildsReached)).client, ENTRANT)).rejects.toBeInstanceOf(DiscordAPIError);
	});
});

describe("the ranked server memo", () => {
	it("reads the ranking once for calls inside the TTL, and again once it has passed", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2027-01-23T18:00:00.000Z"));
		const { client, fetchUser } = fakeClient(showing(RATED_GUILD));

		await checkTournamentEligibility(client, ENTRANT);
		await checkTournamentEligibility(client, ENTRANT);
		expect(mocks.ratingsOf).toHaveBeenCalledTimes(1);
		// The entrant's own tag is never memoized.
		expect(fetchUser).toHaveBeenCalledTimes(2);

		vi.setSystemTime(Date.now() + TTL + 1);
		await checkTournamentEligibility(client, ENTRANT);
		expect(mocks.ratingsOf).toHaveBeenCalledTimes(2);
	});

	it("shares one ranking read between calls that arrive while it runs", async () => {
		const { client } = fakeClient(showing(RATED_GUILD));

		const answers = await Promise.all([checkTournamentEligibility(client, ENTRANT), checkTournamentEligibility(client, ENTRANT), checkTournamentEligibility(client, ENTRANT)]);

		expect(answers.every((answer) => answer.eligible)).toBe(true);
		expect(mocks.ratingsOf).toHaveBeenCalledTimes(1);
	});

	it("never memoizes a failed read", async () => {
		const { client } = fakeClient(showing(RATED_GUILD));
		mocks.ratingsOf.mockRejectedValueOnce(new Error("mongo down"));

		await expect(checkTournamentEligibility(client, ENTRANT)).rejects.toThrow("mongo down");
		await expect(checkTournamentEligibility(client, ENTRANT)).resolves.toMatchObject({ eligible: true });
	});
});
