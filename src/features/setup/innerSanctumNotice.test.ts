import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Guild } from "discord.js";

// ── innerSanctumNotice (2026-11 item 369) ──────────────────────────────────
// The one way Dero posts an admin notice in 🔒inner-sanctum in place of an owner DM.
// Pins its four answers: posted (and the once key written only after Discord took the
// post), already-posted (no send), deferred (no channel to post in yet, nothing logged so
// a later call posts), and failed (a refused post, nothing logged, never thrown).

vi.mock("@db/stores/botLogStore.js", () => ({ botLogStore: { has: vi.fn(), log: vi.fn() } }));

import { postInnerSanctumNotice } from "./innerSanctumNotice.js";
import { botLogStore } from "@db/stores/botLogStore.js";

const logMock = botLogStore as unknown as { has: ReturnType<typeof vi.fn>; log: ReturnType<typeof vi.fn> };

const SANCTUM = "sanctum-1";
const ONCE_KEY = "some_notice_sent";
const EMBEDS = [{ title: "A notice" }];

function makeGuild(channel: unknown = undefined) {
	const send = vi.fn(async (_message: unknown) => ({ id: "posted" }));
	const sanctum = channel === undefined ? { id: SANCTUM, isSendable: () => true, send } : channel;
	const channelsFetch = vi.fn(async (id: string) => (id === SANCTUM ? sanctum : null));
	const guild = { id: "guild-1", client: { channels: { fetch: channelsFetch } } } as unknown as Guild;
	return { guild, send, channelsFetch };
}

const stored = { adminChannelId: SANCTUM };

beforeEach(() => {
	vi.clearAllMocks();
	vi.spyOn(console, "warn").mockImplementation(() => undefined);
	logMock.has.mockResolvedValue(false);
	logMock.log.mockResolvedValue(undefined);
});

describe("postInnerSanctumNotice", () => {
	it("posts the embeds with every mention parsed out and answers posted", async () => {
		const { guild, send, channelsFetch } = makeGuild();
		expect(await postInnerSanctumNotice(guild, stored, { embeds: EMBEDS })).toBe("posted");
		expect(channelsFetch).toHaveBeenCalledWith(SANCTUM);
		expect(send).toHaveBeenCalledWith({ embeds: EMBEDS, allowedMentions: { parse: [] } });
	});

	it("writes the once key with its metadata and outcome posted, only after the send", async () => {
		const { guild, send } = makeGuild();
		await postInnerSanctumNotice(guild, stored, { embeds: EMBEDS, onceKey: ONCE_KEY, onceMetadata: { hiddenCategoryIds: ["cat-1"] } });

		expect(logMock.log).toHaveBeenCalledOnce();
		expect(logMock.log).toHaveBeenCalledWith("guild-1", ONCE_KEY, { hiddenCategoryIds: ["cat-1"], outcome: "posted" });
		expect(send.mock.invocationCallOrder[0]!).toBeLessThan(logMock.log.mock.invocationCallOrder[0]!);
	});

	it("answers already-posted and sends nothing when the once key is already written", async () => {
		logMock.has.mockResolvedValue(true);
		const { guild, send, channelsFetch } = makeGuild();
		expect(await postInnerSanctumNotice(guild, stored, { embeds: EMBEDS, onceKey: ONCE_KEY })).toBe("already-posted");
		expect(logMock.has).toHaveBeenCalledWith("guild-1", ONCE_KEY);
		expect(channelsFetch).not.toHaveBeenCalled();
		expect(send).not.toHaveBeenCalled();
		expect(logMock.log).not.toHaveBeenCalled();
	});

	it.each([
		["the stored row has no adminChannelId", { adminChannelId: null }],
		["there is no stored row at all", null],
	])("defers, logging nothing, when %s", async (_case, row) => {
		const { guild, send, channelsFetch } = makeGuild();
		expect(await postInnerSanctumNotice(guild, row, { embeds: EMBEDS, onceKey: ONCE_KEY })).toBe("deferred");
		expect(channelsFetch).not.toHaveBeenCalled();
		expect(send).not.toHaveBeenCalled();
		expect(logMock.log).not.toHaveBeenCalled();
	});

	it("defers, logging nothing, when the channel fetch rejects", async () => {
		const { guild, send, channelsFetch } = makeGuild();
		channelsFetch.mockRejectedValue(new Error("Unknown Channel"));
		expect(await postInnerSanctumNotice(guild, stored, { embeds: EMBEDS, onceKey: ONCE_KEY })).toBe("deferred");
		expect(send).not.toHaveBeenCalled();
		expect(logMock.log).not.toHaveBeenCalled();
	});

	it("defers, logging nothing, when the channel is gone", async () => {
		const { guild, channelsFetch } = makeGuild();
		channelsFetch.mockResolvedValue(null);
		expect(await postInnerSanctumNotice(guild, stored, { embeds: EMBEDS, onceKey: ONCE_KEY })).toBe("deferred");
		expect(logMock.log).not.toHaveBeenCalled();
	});

	it("defers, logging nothing, when the channel is not one Dero can send in", async () => {
		const send = vi.fn(async () => ({ id: "posted" }));
		const { guild } = makeGuild({ id: SANCTUM, isSendable: () => false, send });
		expect(await postInnerSanctumNotice(guild, stored, { embeds: EMBEDS, onceKey: ONCE_KEY })).toBe("deferred");
		expect(send).not.toHaveBeenCalled();
		expect(logMock.log).not.toHaveBeenCalled();
	});

	it("answers failed, logging nothing and never throwing, when the send is refused", async () => {
		const { guild, send } = makeGuild();
		send.mockRejectedValue(new Error("Missing Access"));
		await expect(postInnerSanctumNotice(guild, stored, { embeds: EMBEDS, onceKey: ONCE_KEY })).resolves.toBe("failed");
		expect(logMock.log).not.toHaveBeenCalled();
	});

	it("answers failed, never throwing, when the once key cannot be read", async () => {
		logMock.has.mockRejectedValue(new Error("mongo down"));
		const { guild, send } = makeGuild();
		await expect(postInnerSanctumNotice(guild, stored, { embeds: EMBEDS, onceKey: ONCE_KEY })).resolves.toBe("failed");
		expect(send).not.toHaveBeenCalled();
	});

	it("still answers posted when the once key write fails after the post landed", async () => {
		logMock.log.mockRejectedValue(new Error("mongo down"));
		const { guild, send } = makeGuild();
		await expect(postInnerSanctumNotice(guild, stored, { embeds: EMBEDS, onceKey: ONCE_KEY })).resolves.toBe("posted");
		expect(send).toHaveBeenCalledOnce();
	});

	it("reads and writes no record at all without an onceKey", async () => {
		const { guild, send } = makeGuild();
		expect(await postInnerSanctumNotice(guild, stored, { embeds: EMBEDS })).toBe("posted");
		expect(send).toHaveBeenCalledOnce();
		expect(logMock.has).not.toHaveBeenCalled();
		expect(logMock.log).not.toHaveBeenCalled();
	});
});
