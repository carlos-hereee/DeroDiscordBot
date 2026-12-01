import { describe, it, expect, vi, beforeEach } from "vitest";
import { DiscordAPIError, RESTJSONErrorCodes, type Guild } from "discord.js";

// ── the auto leave DM (2026-11 item 369) ────────────────────────────────────
// Both leave paths (the boot sweep's 50013 and the permissions grace period) send ONE
// copy entry, setup.autoLeaveDm in the guild's pack, with the one install URL, through the
// owner DM gate with the kind "auto-leave"; the leave follows whatever the DM answered.
// The DM reaches the owner through guild.client.users.fetch (utils/directMessage.ts).

const mocks = vi.hoisted(() => ({ findByGuildId: vi.fn(), update: vi.fn(), log: vi.fn(), has: vi.fn() }));

vi.mock("@db/stores/guildConfigStore.js", () => ({ guildConfigStore: { findByGuildId: mocks.findByGuildId, update: mocks.update } }));
vi.mock("@db/stores/botLogStore.js", () => ({ botLogStore: { log: mocks.log, has: mocks.has } }));
// The real module keeps every other export GuildSetupManager reads; only the install URL is pinned.
vi.mock("@utils/config.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("@utils/config.js")>()), botInviteLink: "https://invite.example/dero" }));

import { leaveUnbuildableGuild, sendAutoLeaveDirectMessage } from "./autoLeave.js";
import { GuildSetupManager } from "./GuildSetupManager.js";
import * as directMessage from "@utils/directMessage.js";
import { BOT_LOG_EVENTS } from "@base/constants/BOT_LOG_EVENTS.js";
import { rokCommanderCopy } from "@base/copy/packs/rok-commander.pack.js";
import { generalEventsCopy } from "@base/copy/packs/general-events.pack.js";

const INVITE = "https://invite.example/dero";
// The personal contact handle the old 50013 DM carried; no auto leave DM may name it again.
const RETIRED_HANDLE = "silent6804";
const DAY_MS = 24 * 60 * 60 * 1000;

type SentDm = { content?: string; allowedMentions?: unknown };

function makeGuild(send = vi.fn(async (_message: SentDm) => undefined)) {
	const usersFetch = vi.fn(async () => ({ send }));
	const leave = vi.fn(async () => undefined);
	const guild = {
		id: "guild-1",
		name: "Test Realm",
		ownerId: "owner-1",
		client: { users: { fetch: usersFetch } },
		leave,
		channels: { create: vi.fn() },
	} as unknown as Guild;
	return { guild, send, usersFetch, leave };
}

const sentContent = (send: ReturnType<typeof vi.fn>): string => (send.mock.calls[0]![0] as SentDm).content ?? "";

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
	vi.restoreAllMocks();
	vi.clearAllMocks();
	vi.spyOn(console, "warn").mockImplementation(() => undefined);
	vi.spyOn(console, "error").mockImplementation(() => undefined);
	mocks.findByGuildId.mockResolvedValue(null);
	mocks.log.mockResolvedValue(undefined);
	mocks.update.mockResolvedValue(undefined);
});

describe("sendAutoLeaveDirectMessage", () => {
	it("sends the default pack's autoLeaveDm with the install URL when the guild has no row", async () => {
		const { guild, send, usersFetch } = makeGuild();
		expect(await sendAutoLeaveDirectMessage(guild)).toBe("sent");

		expect(usersFetch).toHaveBeenCalledWith("owner-1");
		expect(sentContent(send)).toBe(rokCommanderCopy.setup.autoLeaveDm("Test Realm", INVITE));
		expect(sentContent(send)).toContain(INVITE);
		expect((send.mock.calls[0]![0] as SentDm).allowedMentions).toEqual({ parse: [] });
	});

	it("speaks in the general-events pack voice when the stored row says so", async () => {
		mocks.findByGuildId.mockResolvedValue({ pluginId: "general-events" });
		const { guild, send } = makeGuild();
		await sendAutoLeaveDirectMessage(guild);
		expect(sentContent(send)).toBe(generalEventsCopy.setup.autoLeaveDm("Test Realm", INVITE));
	});

	it("falls back to the default pack when the row read fails", async () => {
		mocks.findByGuildId.mockRejectedValue(new Error("mongo down"));
		const { guild, send } = makeGuild();
		expect(await sendAutoLeaveDirectMessage(guild)).toBe("sent");
		expect(sentContent(send)).toBe(rokCommanderCopy.setup.autoLeaveDm("Test Realm", INVITE));
	});

	it("goes through the owner DM gate with the kind auto-leave", async () => {
		const gate = vi.spyOn(directMessage, "sendOwnerDirectMessage");
		const { guild } = makeGuild();
		await sendAutoLeaveDirectMessage(guild);
		expect(gate).toHaveBeenCalledWith(guild, "auto-leave", expect.objectContaining({ content: expect.any(String) }));
	});

	it("never names the retired personal contact handle, in either pack", async () => {
		const { guild, send } = makeGuild();
		await sendAutoLeaveDirectMessage(guild);
		expect(sentContent(send)).not.toContain(RETIRED_HANDLE);
		expect(rokCommanderCopy.setup.autoLeaveDm("Test Realm", INVITE)).not.toContain(RETIRED_HANDLE);
		expect(generalEventsCopy.setup.autoLeaveDm("Test Realm", INVITE)).not.toContain(RETIRED_HANDLE);
	});

	it("answers closed, without throwing, when the owner's DMs are closed", async () => {
		const send = vi.fn(async (_message: SentDm) => {
			throw dmClosedError();
		});
		const { guild } = makeGuild(send);
		await expect(sendAutoLeaveDirectMessage(guild)).resolves.toBe("closed");
	});
});

describe("leaveUnbuildableGuild", () => {
	it("sends the DM, then leaves", async () => {
		const { guild, send, leave } = makeGuild();
		await leaveUnbuildableGuild(guild);
		expect(send).toHaveBeenCalledOnce();
		expect(leave).toHaveBeenCalledOnce();
		expect(send.mock.invocationCallOrder[0]!).toBeLessThan(leave.mock.invocationCallOrder[0]!);
	});

	it("still leaves when the DM is closed", async () => {
		const { guild, leave } = makeGuild(
			vi.fn(async (_message: SentDm) => {
				throw dmClosedError();
			})
		);
		await leaveUnbuildableGuild(guild);
		expect(leave).toHaveBeenCalledOnce();
	});

	it("still leaves when the DM fails for any other reason", async () => {
		const { guild, leave } = makeGuild(
			vi.fn(async (_message: SentDm) => {
				throw new Error("gateway hiccup");
			})
		);
		await leaveUnbuildableGuild(guild);
		expect(leave).toHaveBeenCalledOnce();
	});

	it("does not throw when the leave itself is refused", async () => {
		const { guild, leave } = makeGuild();
		leave.mockRejectedValue(new Error("Unknown Guild"));
		await expect(leaveUnbuildableGuild(guild)).resolves.toBeUndefined();
	});
});

// GuildSetupManager.executeAutoLeave is private; it is reached the way production reaches
// it, through the public createManagedCategory meeting a 50013 on a guild whose permission
// failure is older than the grace period.
describe("GuildSetupManager's grace period auto leave", () => {
	it("sends the same copy entry with the install URL, audits the DM outcome and leaves", async () => {
		mocks.findByGuildId.mockResolvedValue({ firstPermissionFailureAt: new Date(Date.now() - 30 * DAY_MS) });
		const { guild, send, leave } = makeGuild();
		(guild.channels.create as ReturnType<typeof vi.fn>).mockRejectedValue(
			new DiscordAPIError({ code: 50013, message: "Missing Permissions" }, 50013, 403, "POST", "/guilds/1/channels", {})
		);

		expect(await GuildSetupManager.createManagedCategory(guild, "gamesCategoryId", "owner-1", null, null)).toBeNull();

		expect(send).toHaveBeenCalledOnce();
		expect(sentContent(send)).toBe(rokCommanderCopy.setup.autoLeaveDm("Test Realm", INVITE));
		expect(mocks.log).toHaveBeenCalledWith("guild-1", BOT_LOG_EVENTS.AUTO_LEFT_GUILD, expect.objectContaining({ dmSent: "sent" }));
		expect(leave).toHaveBeenCalledOnce();
	});
});
