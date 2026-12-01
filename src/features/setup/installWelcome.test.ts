import { describe, it, expect, vi, beforeEach } from "vitest";
import { Collection, DiscordAPIError, RESTJSONErrorCodes, type Client, type Guild } from "discord.js";

// ── the install welcome and the re-invite pairing code (2026-11 item 369) ──────
// Pins what the plan promises about the join DMs: on first install ONE DM carrying the
// welcome and the pairing code as two embeds, at most once per server for good; on any
// later join the pairing code alone; the records written only once Discord accepted the
// DM; a chip that pings nobody, with the typed /setup when no command id resolves. The
// DM reaches the owner through guild.client.users.fetch (utils/directMessage.ts), so the
// fake guild carries that client. The stores are mocked like OnboardingCheck's.

vi.mock("@db/stores/guildConfigStore.js", () => ({ guildConfigStore: { findByGuildId: vi.fn() } }));
vi.mock("@db/stores/botLogStore.js", () => ({ botLogStore: { has: vi.fn(), log: vi.fn() } }));
vi.mock("@db/stores/pendingPairingStore.js", () => ({ pendingPairingStore: { issue: vi.fn() } }));

import {
	_resetSetupCommandIdCache,
	fetchSetupCommandId,
	formatSetupMention,
	greetOwnerOnJoin,
	sendInstallWelcome,
	sendReinvitePairingCode,
} from "./installWelcome.js";
import { guildConfigStore } from "@db/stores/guildConfigStore.js";
import { botLogStore } from "@db/stores/botLogStore.js";
import { pendingPairingStore } from "@db/stores/pendingPairingStore.js";
import { BOT_LOG_EVENTS } from "@base/constants/BOT_LOG_EVENTS.js";
import { rokCommanderCopy } from "@base/copy/packs/rok-commander.pack.js";
import { generalEventsCopy } from "@base/copy/packs/general-events.pack.js";

const configMock = guildConfigStore as unknown as { findByGuildId: ReturnType<typeof vi.fn> };
const logMock = botLogStore as unknown as { has: ReturnType<typeof vi.fn>; log: ReturnType<typeof vi.fn> };
const pairingMock = pendingPairingStore as unknown as { issue: ReturnType<typeof vi.fn> };

const SETUP_ID = "111222333444555666";
const GUILD_SETUP_ID = "999888777666555444";
const PAIRING_CODE = "ABC123";

type FakeCommand = { id: string; name: string };
type SentPayload = { embeds: Array<{ data: { title?: string; description?: string } }>; allowedMentions?: unknown };

function commandManager(cached: FakeCommand[], fetched: FakeCommand[] = cached) {
	const toCollection = (list: FakeCommand[]) => new Collection(list.map((command) => [command.id, command]));
	return { cache: toCollection(cached), fetch: vi.fn(async () => toCollection(fetched)) };
}

function makeClient(global = commandManager([{ id: SETUP_ID, name: "setup" }])): Client {
	return { application: { commands: global } } as unknown as Client;
}

function makeGuild(id = "guild-1", send = vi.fn(async (_payload: SentPayload) => undefined), guildCommands = commandManager([])) {
	const usersFetch = vi.fn(async () => ({ send }));
	const guild = {
		id,
		name: "Test Realm",
		ownerId: "owner-1",
		commands: guildCommands,
		client: { users: { fetch: usersFetch } },
		fetchOwner: vi.fn(async () => {
			throw new Error("the owner DM goes through guild.client.users.fetch, never fetchOwner");
		}),
	} as unknown as Guild;
	return { guild, send, usersFetch };
}

const sentPayload = (send: ReturnType<typeof vi.fn>, call = 0): SentPayload => send.mock.calls[call]![0] as SentPayload;
const sentTitles = (send: ReturnType<typeof vi.fn>, call = 0): Array<string | undefined> => sentPayload(send, call).embeds.map((embed) => embed.data.title);
const loggedEvents = () => logMock.log.mock.calls.map((call) => call[1]);

function dmClosedError(): DiscordAPIError {
	return new DiscordAPIError(
		{ code: RESTJSONErrorCodes.CannotSendMessagesToThisUser, message: "Cannot send messages to this user" },
		RESTJSONErrorCodes.CannotSendMessagesToThisUser,
		403,
		"POST",
		"/channels/1/messages",
		{}
	);
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.spyOn(console, "warn").mockImplementation(() => undefined);
	_resetSetupCommandIdCache();
	logMock.has.mockResolvedValue(false);
	logMock.log.mockResolvedValue(undefined);
	configMock.findByGuildId.mockResolvedValue(null);
	pairingMock.issue.mockResolvedValue(PAIRING_CODE);
});

describe("formatSetupMention", () => {
	it("builds Discord's command chip", () => {
		expect(formatSetupMention(SETUP_ID)).toBe(`</setup:${SETUP_ID}>`);
	});
});

describe("fetchSetupCommandId", () => {
	it("reads the global cache first and keeps the id for later calls", async () => {
		const global = commandManager([{ id: SETUP_ID, name: "setup" }]);
		const client = makeClient(global);
		expect(await fetchSetupCommandId(client)).toBe(SETUP_ID);
		expect(await fetchSetupCommandId(makeClient(commandManager([])))).toBe(SETUP_ID);
		expect(global.fetch).not.toHaveBeenCalled();
	});

	it("fetches the global list once when the cache is cold", async () => {
		const global = commandManager([], [{ id: SETUP_ID, name: "setup" }]);
		expect(await fetchSetupCommandId(makeClient(global))).toBe(SETUP_ID);
		expect(global.fetch).toHaveBeenCalledOnce();
	});

	it("falls back to the guild's own commands, as dev registers them, and fetches the global list only once", async () => {
		const global = commandManager([]);
		const client = makeClient(global);
		const { guild } = makeGuild("guild-1", undefined, commandManager([], [{ id: GUILD_SETUP_ID, name: "setup" }]));
		expect(await fetchSetupCommandId(client, guild)).toBe(GUILD_SETUP_ID);
		expect(await fetchSetupCommandId(client, guild)).toBe(GUILD_SETUP_ID);
		expect(global.fetch).toHaveBeenCalledOnce();
	});

	it("answers null when /setup is registered nowhere", async () => {
		const { guild } = makeGuild();
		expect(await fetchSetupCommandId(makeClient(commandManager([])), guild)).toBeNull();
	});
});

describe("sendInstallWelcome", () => {
	it("sends ONE DM with the welcome and the pairing code as two embeds, then logs both records", async () => {
		const { guild, send, usersFetch } = makeGuild();
		expect(await sendInstallWelcome(guild, makeClient())).toBe("sent");

		expect(send).toHaveBeenCalledOnce();
		expect(usersFetch).toHaveBeenCalledWith("owner-1");
		expect(guild.fetchOwner).not.toHaveBeenCalled();
		expect(sentTitles(send)).toEqual([rokCommanderCopy.arrival.title, rokCommanderCopy.pairingCode.title]);
		expect(sentPayload(send).embeds[1]!.data.description).toContain(PAIRING_CODE);
		expect(loggedEvents()).toEqual([BOT_LOG_EVENTS.INTRO_DM_SENT, BOT_LOG_EVENTS.PAIRING_CODE_SENT]);
		expect(logMock.log).toHaveBeenCalledWith("guild-1", BOT_LOG_EVENTS.INTRO_DM_SENT, { ownerId: "owner-1" });
	});

	it("pings nobody and logs no DM text or server name", async () => {
		const { guild, send } = makeGuild();
		await sendInstallWelcome(guild, makeClient());
		expect(sentPayload(send).allowedMentions).toEqual({ parse: [] });
		const metadata = JSON.stringify(logMock.log.mock.calls.map((call) => call[2]));
		expect(metadata).not.toContain("Test Realm");
		expect(metadata).not.toContain("setup:");
		expect(metadata).not.toContain(PAIRING_CODE);
	});

	it("sends nothing once INTRO_DM_SENT exists", async () => {
		logMock.has.mockResolvedValue(true);
		const { guild, send } = makeGuild();
		expect(await sendInstallWelcome(guild, makeClient())).toBe("already-welcomed");
		expect(send).not.toHaveBeenCalled();
		expect(pairingMock.issue).not.toHaveBeenCalled();
		expect(logMock.has).toHaveBeenCalledWith("guild-1", BOT_LOG_EVENTS.INTRO_DM_SENT);
	});

	it("writes nothing when Discord answers that the owner's DMs are closed (50007)", async () => {
		const send = vi.fn(async (_payload: SentPayload) => {
			throw dmClosedError();
		});
		const { guild } = makeGuild("guild-1", send);
		await expect(sendInstallWelcome(guild, makeClient())).resolves.toBe("closed");
		expect(logMock.log).not.toHaveBeenCalled();
	});

	it("writes nothing when the DM fails for any other reason, and throws nothing", async () => {
		const send = vi.fn(async (_payload: SentPayload) => {
			throw new Error("gateway hiccup");
		});
		const { guild } = makeGuild("guild-1", send);
		await expect(sendInstallWelcome(guild, makeClient())).resolves.toBe("failed");
		expect(logMock.log).not.toHaveBeenCalled();
	});

	it("puts the clickable /setup chip in the welcome when the command id resolves", async () => {
		const { guild, send } = makeGuild();
		await sendInstallWelcome(guild, makeClient());
		expect(sentPayload(send).embeds[0]!.data.description).toContain(`</setup:${SETUP_ID}>`);
	});

	it("falls back to the typed /setup when no command id resolves anywhere", async () => {
		const { guild, send } = makeGuild();
		await sendInstallWelcome(guild, makeClient(commandManager([])));
		const body = sentPayload(send).embeds[0]!.data.description ?? "";
		expect(body).toContain("`/setup`");
		expect(body).not.toContain("</setup:");
		expect(loggedEvents()).toEqual([BOT_LOG_EVENTS.INTRO_DM_SENT, BOT_LOG_EVENTS.PAIRING_CODE_SENT]);
	});

	it("uses the kingdom pack when the guild has no row yet", async () => {
		const { guild, send } = makeGuild();
		await sendInstallWelcome(guild, makeClient());
		const welcome = sentPayload(send).embeds[0]!.data;
		expect(welcome.title).toBe(rokCommanderCopy.arrival.title);
		expect(welcome.description).toContain("**Test Realm**");
		expect(welcome.description).not.toContain("{{");
	});

	it("speaks in the general-events pack voice when the stored row says so, in both embeds", async () => {
		configMock.findByGuildId.mockResolvedValue({ pluginId: "general-events" });
		const { guild, send } = makeGuild();
		await sendInstallWelcome(guild, makeClient());
		expect(sentTitles(send)).toEqual([generalEventsCopy.arrival.title, generalEventsCopy.pairingCode.title]);
	});

	it("sends the welcome alone, and logs no PAIRING_CODE_SENT, when the pairing code cannot be issued", async () => {
		pairingMock.issue.mockRejectedValue(new Error("mongo down"));
		const { guild, send } = makeGuild();
		expect(await sendInstallWelcome(guild, makeClient())).toBe("sent");
		expect(send).toHaveBeenCalledOnce();
		expect(sentTitles(send)).toEqual([rokCommanderCopy.arrival.title]);
		expect(loggedEvents()).toEqual([BOT_LOG_EVENTS.INTRO_DM_SENT]);
	});

	it("swallows a failed record read rather than throwing into GuildCreate", async () => {
		logMock.has.mockRejectedValue(new Error("mongo down"));
		const { guild, send } = makeGuild();
		await expect(sendInstallWelcome(guild, makeClient())).resolves.toBe("error");
		expect(send).not.toHaveBeenCalled();
	});

	it("sends once when GuildCreate and the ClientReady sweep reach one guild together", async () => {
		const { guild, send } = makeGuild();
		const client = makeClient();
		const outcomes = await Promise.all([sendInstallWelcome(guild, client), sendInstallWelcome(guild, client)]);
		expect(send).toHaveBeenCalledOnce();
		expect(outcomes).toEqual(["sent", "in-flight"]);
	});
});

describe("sendReinvitePairingCode", () => {
	it("sends the pairing code embed alone and logs PAIRING_CODE_SENT once Discord accepted it", async () => {
		const { guild, send } = makeGuild();
		expect(await sendReinvitePairingCode(guild)).toBe("sent");
		expect(send).toHaveBeenCalledOnce();
		expect(sentTitles(send)).toEqual([rokCommanderCopy.pairingCode.title]);
		expect(sentPayload(send).embeds[0]!.data.description).toContain(PAIRING_CODE);
		expect(loggedEvents()).toEqual([BOT_LOG_EVENTS.PAIRING_CODE_SENT]);
	});

	it("logs nothing when the DM is closed", async () => {
		const send = vi.fn(async (_payload: SentPayload) => {
			throw dmClosedError();
		});
		const { guild } = makeGuild("guild-1", send);
		expect(await sendReinvitePairingCode(guild)).toBe("closed");
		expect(logMock.log).not.toHaveBeenCalled();
	});

	it("never throws when the code cannot be issued, and sends nothing", async () => {
		pairingMock.issue.mockRejectedValue(new Error("mongo down"));
		const { guild, send } = makeGuild();
		await expect(sendReinvitePairingCode(guild)).resolves.toBe("error");
		expect(send).not.toHaveBeenCalled();
	});
});

describe("greetOwnerOnJoin", () => {
	// 2026-11 item 369 D2: a server re-invited before it finished setup (a row with
	// setupComplete false) that already had its welcome gets the code alone, once.
	it("sends exactly one DM, the pairing code embed alone, when INTRO_DM_SENT is already written", async () => {
		configMock.findByGuildId.mockResolvedValue({ setupComplete: false });
		logMock.has.mockImplementation(async (_guildId: string, key: string) => key === BOT_LOG_EVENTS.INTRO_DM_SENT);
		const { guild, send } = makeGuild();

		await greetOwnerOnJoin(guild, makeClient());

		expect(send).toHaveBeenCalledOnce();
		expect(sentTitles(send)).toEqual([rokCommanderCopy.pairingCode.title]);
		expect(loggedEvents()).toEqual([BOT_LOG_EVENTS.PAIRING_CODE_SENT]);
	});

	it("sends the install welcome when INTRO_DM_SENT is missing", async () => {
		const { guild, send } = makeGuild();

		await greetOwnerOnJoin(guild, makeClient());

		expect(send).toHaveBeenCalledOnce();
		expect(sentTitles(send)).toEqual([rokCommanderCopy.arrival.title, rokCommanderCopy.pairingCode.title]);
		expect(loggedEvents()).toEqual([BOT_LOG_EVENTS.INTRO_DM_SENT, BOT_LOG_EVENTS.PAIRING_CODE_SENT]);
	});

	it("sends nothing when the welcome record cannot be read, rather than guess", async () => {
		logMock.has.mockRejectedValue(new Error("mongo down"));
		const { guild, send } = makeGuild();
		await expect(greetOwnerOnJoin(guild, makeClient())).resolves.toBeUndefined();
		expect(send).not.toHaveBeenCalled();
		expect(pairingMock.issue).not.toHaveBeenCalled();
	});
});
