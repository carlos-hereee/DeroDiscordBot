import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Client, Guild } from "discord.js";

// ── Discord Onboarding compatibility ───────────────────────────────────────
// The check exists to stop a guild's new members being blind to the bot. As of
// the 🎮 ARCADE GAMES work there are TWO managed categories, and a guild whose
// homebase is defaulted while its arcade is not has members who can read
// announcements and cannot find a single game. That is the same discovery
// problem this check was built for, one surface over, so it must warn on either.
//
// The heads up posts in 🔒inner-sanctum (the stored adminChannelId), never as an owner
// DM (2026-11 item 369), so the fake guild's client resolves that channel and the
// once per server record is written only after the post landed.

vi.mock("@db/stores/guildConfigStore.js", () => ({ guildConfigStore: { findByGuildId: vi.fn() } }));
vi.mock("@db/stores/botLogStore.js", () => ({ botLogStore: { has: vi.fn(), log: vi.fn() } }));

import { checkOnboardingAndNotifyAdmins } from "./OnboardingCheck.js";
import { guildConfigStore } from "@db/stores/guildConfigStore.js";
import { botLogStore } from "@db/stores/botLogStore.js";
import { BOT_LOG_EVENTS } from "@base/constants/BOT_LOG_EVENTS.js";
import { rokCommanderCopy } from "@base/copy/packs/rok-commander.pack.js";
import { setupCopy } from "./setupCopy.js";

const configMock = guildConfigStore as unknown as { findByGuildId: ReturnType<typeof vi.fn> };
const logMock = botLogStore as unknown as { has: ReturnType<typeof vi.fn>; log: ReturnType<typeof vi.fn> };

const HOMEBASE = "cat-1";
const ARCADE = "games-cat-1";
const SANCTUM = "sanctum-1";

type SentNotice = { embeds: Array<{ data: { title?: string; description?: string } }>; allowedMentions?: unknown };

// `defaults` is the set of category ids the admin added to Onboarding's Default
// Channels list. Everything not in it is hidden from new members until they opt in.
function makeGuild(defaults: string[]) {
	const send = vi.fn(async (_notice: SentNotice) => ({ id: "posted" }));
	const sanctum = { id: SANCTUM, isSendable: () => true, send };
	const channelsFetch = vi.fn(async (id: string) => (id === SANCTUM ? sanctum : null));
	const ownerSend = vi.fn(async () => undefined);
	const usersFetch = vi.fn(async () => ({ send: ownerSend }));
	const fetchOwner = vi.fn(async () => ({ send: ownerSend }));
	const guild = {
		id: "guild-1",
		name: "Test Guild",
		ownerId: "owner-1",
		features: ["COMMUNITY"],
		client: { channels: { fetch: channelsFetch }, users: { fetch: usersFetch } },
		fetchOnboarding: async () => ({ enabled: true, prompts: new Map(), defaultChannels: new Set(defaults) }),
		fetchOwner,
	} as unknown as Guild;
	return { guild, send, channelsFetch, ownerSend, usersFetch, fetchOwner };
}

const run = (guild: Guild) => checkOnboardingAndNotifyAdmins({} as Client, guild);
const noticeBody = (send: ReturnType<typeof vi.fn>): string => (send.mock.calls[0]![0] as SentNotice).embeds[0]!.data.description ?? "";
const loggedEvents = () => logMock.log.mock.calls.map((call) => call[1]);

beforeEach(() => {
	vi.clearAllMocks();
	vi.spyOn(console, "warn").mockImplementation(() => undefined);
	logMock.has.mockResolvedValue(false);
	logMock.log.mockResolvedValue(undefined);
	configMock.findByGuildId.mockResolvedValue({ categoryId: HOMEBASE, gamesCategoryId: ARCADE, adminChannelId: SANCTUM });
});

describe("checkOnboardingAndNotifyAdmins", () => {
	it("stays silent when BOTH managed categories are already defaulted", async () => {
		const { guild, send } = makeGuild([HOMEBASE, ARCADE]);
		await run(guild);
		expect(send).not.toHaveBeenCalled();
		// Deliberately no idempotency row either: if the admin later removes one
		// from defaults, the next restart must catch it.
		expect(logMock.log).not.toHaveBeenCalled();
	});

	it("warns when only the ARCADE category is hidden", async () => {
		// The case that did not exist before the arcade. A homebase only check
		// would have gone silent here and left members unable to find any game.
		const { guild, send } = makeGuild([HOMEBASE]);
		await run(guild);

		expect(send).toHaveBeenCalledOnce();
		expect(noticeBody(send)).toContain(rokCommanderCopy.setup.gamesCategoryName);
		// And does NOT tell the admins to fix the one they already fixed.
		expect(noticeBody(send)).not.toContain(rokCommanderCopy.setup.categoryName);
	});

	it("warns when only the homebase category is hidden", async () => {
		const { guild, send } = makeGuild([ARCADE]);
		await run(guild);
		expect(noticeBody(send)).toContain(rokCommanderCopy.setup.categoryName);
		expect(noticeBody(send)).not.toContain(rokCommanderCopy.setup.gamesCategoryName);
	});

	it("names both when both are hidden, in one post rather than two", async () => {
		const { guild, send } = makeGuild([]);
		await run(guild);
		expect(send).toHaveBeenCalledOnce();
		expect(noticeBody(send)).toContain(rokCommanderCopy.setup.categoryName);
		expect(noticeBody(send)).toContain(rokCommanderCopy.setup.gamesCategoryName);
	});

	it("posts the heads up in 🔒inner-sanctum with the setup copy's title and no mention parsed", async () => {
		const { guild, send, channelsFetch } = makeGuild([HOMEBASE]);
		await run(guild);
		expect(channelsFetch).toHaveBeenCalledWith(SANCTUM);
		const notice = send.mock.calls[0]![0] as SentNotice;
		expect(notice.embeds[0]!.data.title).toBe(setupCopy.onboardingHeadsUp.title);
		expect(notice.allowedMentions).toEqual({ parse: [] });
	});

	it("logs ONBOARDING_HEADSUP_SENT after the post, so the next boot skips the check", async () => {
		const { guild, send } = makeGuild([HOMEBASE]);
		await run(guild);
		expect(loggedEvents()).toEqual([BOT_LOG_EVENTS.ONBOARDING_HEADSUP_SENT]);
		expect(send.mock.invocationCallOrder[0]!).toBeLessThan(logMock.log.mock.invocationCallOrder[0]!);
	});

	it("does nothing at all once ONBOARDING_HEADSUP_SENT exists", async () => {
		logMock.has.mockResolvedValue(true);
		const { guild, send } = makeGuild([]);
		await run(guild);
		expect(send).not.toHaveBeenCalled();
		expect(logMock.log).not.toHaveBeenCalled();
	});

	it("ignores an arcade category that does not exist yet", async () => {
		// A legacy row carries null until the boot sweep builds it. A category that
		// does not exist is the sweep's problem, not something to tell the admins about.
		configMock.findByGuildId.mockResolvedValue({ categoryId: HOMEBASE, gamesCategoryId: null, adminChannelId: SANCTUM });
		const { guild, send } = makeGuild([HOMEBASE]);
		await run(guild);
		expect(send).not.toHaveBeenCalled();
	});

	// 2026-11 item 285 Phase 2: a fresh install builds 🏰 DERO HEADQUARTERS alone, which is
	// admin only, so the Default Channels warning has nothing members could miss.
	it("stays silent on a Headquarters only install and writes no log, so a later boot can still warn", async () => {
		configMock.findByGuildId.mockResolvedValue({ categoryId: null, gamesCategoryId: null, headquartersCategoryId: "hq-cat-1", adminChannelId: SANCTUM });
		const { guild, send } = makeGuild([]);
		await run(guild);
		expect(send).not.toHaveBeenCalled();
		expect(logMock.log).not.toHaveBeenCalled();
	});

	it("still warns a legacy guild that also has Headquarters", async () => {
		configMock.findByGuildId.mockResolvedValue({ categoryId: HOMEBASE, gamesCategoryId: ARCADE, headquartersCategoryId: "hq-cat-1", adminChannelId: SANCTUM });
		const { guild, send } = makeGuild([ARCADE]);
		await run(guild);
		expect(send).toHaveBeenCalledOnce();
		expect(noticeBody(send)).toContain(rokCommanderCopy.setup.categoryName);
	});

	it("records which categories were hidden, so an operator can tell the cases apart", async () => {
		const { guild } = makeGuild([HOMEBASE]);
		await run(guild);
		const metadata = logMock.log.mock.calls[0]![2] as { hiddenCategoryIds: string[]; outcome: string };
		expect(metadata.hiddenCategoryIds).toEqual([ARCADE]);
		expect(metadata.outcome).toBe("posted");
	});

	// Deferred: the post waits for the repair sweep to restore 🔒inner-sanctum, and the
	// unwritten record lets that later call post.
	it("defers, logging nothing, when the stored row has no adminChannelId", async () => {
		configMock.findByGuildId.mockResolvedValue({ categoryId: HOMEBASE, gamesCategoryId: ARCADE, adminChannelId: null });
		const { guild, send } = makeGuild([HOMEBASE]);
		await run(guild);
		expect(send).not.toHaveBeenCalled();
		expect(logMock.log).not.toHaveBeenCalled();
	});

	it("defers, logging nothing, when the 🔒inner-sanctum fetch fails", async () => {
		const { guild, send, channelsFetch } = makeGuild([HOMEBASE]);
		channelsFetch.mockRejectedValue(new Error("Unknown Channel"));
		await run(guild);
		expect(send).not.toHaveBeenCalled();
		expect(logMock.log).not.toHaveBeenCalled();
	});

	it("never fetches the owner or sends a DM, whatever happens to the post", async () => {
		const posted = makeGuild([]);
		await run(posted.guild);
		const refused = makeGuild([]);
		refused.send.mockRejectedValue(new Error("Missing Access"));
		await run(refused.guild);

		for (const { fetchOwner, usersFetch, ownerSend } of [posted, refused]) {
			expect(fetchOwner).not.toHaveBeenCalled();
			expect(usersFetch).not.toHaveBeenCalled();
			expect(ownerSend).not.toHaveBeenCalled();
		}
		// The refused post wrote no record, so a later boot tries again.
		expect(loggedEvents()).toEqual([BOT_LOG_EVENTS.ONBOARDING_HEADSUP_SENT]);
	});
});
