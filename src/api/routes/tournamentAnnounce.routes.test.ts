import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import request from "supertest";
import express from "express";
import { createHmac } from "crypto";
import { TextChannel, type Client } from "discord.js";

// ── /api/platform/tournament-announce route tests (2026-12 item 493 Phase 5, box 176) ──
// The REAL verifySignature in front of the router (the order server.ts uses) and the REAL feature
// module, over mocked stores and a fake Discord channel. Pinned: the contract's ten keys and
// nothing else, the link only on the platform's own origin (grade R9), the guild's own
// announcements channel or 400, the claim before the send and once per tournament and kind,
// a refused send giving the claim back, and a post that pings nobody.

const { SECRET, API_KEY, store, config } = vi.hoisted(() => ({
	SECRET: "test-secret-at-least-32-chars-long-padding",
	API_KEY: "test-api-key",
	store: { claim: vi.fn(), release: vi.fn() },
	config: { findByGuildId: vi.fn() },
}));
const MOUNT = "/api/platform/tournament-announce";
const GUILD = "100000000000000001";
const CHANNEL = "200000000000000001";

vi.mock("@utils/config.js", () => ({ dashboardSigningSecret: SECRET, dashboardApiKey: API_KEY, requireSignedRequests: true }));
vi.mock("@db/stores/tournamentPostStore.js", () => ({ tournamentPostStore: store }));
vi.mock("@db/stores/guildConfigStore.js", () => ({ guildConfigStore: config }));

import { buildCanonicalString, hashBody } from "@utils/canonicalRequest.js";
import { verifySignature } from "@api/middleware/verifySignature.js";
import { createTournamentAnnounceRouter } from "./tournamentAnnounce.routes.js";

const order: string[] = [];
const send = vi.fn();
let channelGuild = GUILD;
const channel = () => Object.assign(Object.create(TextChannel.prototype) as TextChannel, { id: CHANNEL, guildId: channelGuild, send });
const CLIENT = { channels: { fetch: vi.fn(async () => channel()) } } as unknown as Client;

function buildApp() {
	const app = express();
	app.use(express.json({ verify: (req, _res, buf) => void ((req as express.Request).rawBody = buf.toString("utf8")) }));
	app.use(verifySignature);
	app.use(MOUNT, createTournamentAnnounceRouter(CLIENT));
	return app;
}

function signedPost(body: unknown, signed = true) {
	const text = JSON.stringify(body);
	const timestamp = String(Date.now());
	const canonical = buildCanonicalString({ method: "POST", path: MOUNT, query: "", timestamp, bodyHash: hashBody(text) });
	const headers: Record<string, string> = { "content-type": "application/json", "x-api-key": API_KEY, "x-timestamp": timestamp };
	if (signed) headers["x-signature"] = createHmac("sha256", SECRET).update(canonical, "utf8").digest("hex");
	return request(buildApp()).post(MOUNT).set(headers).send(text);
}

// The body the server builds, as the CLIENT AND BOT CONTRACT note names it.
const BODY = {
	guildId: GUILD,
	tournamentUid: "t-harbor",
	kind: "announce",
	title: "Harbor Cup",
	startsAt: "2027-01-23T20:00:00.000Z",
	publicUrl: "https://www.companyuno.com/app/harbor/plugin/tournament-arc/t/t-harbor",
	headline: "Harbor Cup starts <t:1800000000:F>. Join the bracket.",
	buttonLabel: "Join the bracket",
	sponsorLine: "Sponsored by Harbor Pizza: Slices all night",
	promoLine: "Promoted: Night Market",
};

type SentMessage = {
	embeds: Array<{ data: { description?: string } }>;
	components: Array<{ toJSON(): { components: Array<{ style: number; label?: string; url?: string }> } }>;
	allowedMentions: unknown;
};
const sent = (): SentMessage => send.mock.calls[0][0] as SentMessage;

beforeEach(() => {
	vi.clearAllMocks();
	order.length = 0;
	channelGuild = GUILD;
	config.findByGuildId.mockResolvedValue({ announcementsChannelId: CHANNEL });
	store.claim.mockImplementation(async () => {
		order.push("claim");
		return true;
	});
	store.release.mockResolvedValue(undefined);
	send.mockImplementation(async () => {
		order.push("send");
		return { id: "message-1" };
	});
});

afterEach(() => {
	delete process.env.PLATFORM_CLIENT_ORIGINS;
});

describe("POST /api/platform/tournament-announce", () => {
	it("refuses an unsigned request before anything is read", async () => {
		const res = await signedPost(BODY, false);
		expect(res.status).toBe(401);
		expect(config.findByGuildId).not.toHaveBeenCalled();
	});

	it("posts the server's lines and one link button in the guild's announcements channel, claimed before the send, pinging nobody", async () => {
		const res = await signedPost(BODY);
		expect(res.status).toBe(200);
		expect(res.body).toEqual({ data: { posted: true } });
		expect(order).toEqual(["claim", "send"]);
		expect(store.claim).toHaveBeenCalledWith("t-harbor", "announce", expect.any(Date));
		const message = sent();
		expect(message.embeds[0].data.description).toBe(`${BODY.headline}\n\n${BODY.sponsorLine}\n\n${BODY.promoLine}`);
		const buttons = message.components[0].toJSON().components;
		expect(buttons).toHaveLength(1);
		expect(buttons[0]).toMatchObject({ style: 5, label: "Join the bracket", url: BODY.publicUrl });
		expect(message.allowedMentions).toEqual({ parse: [], roles: [], users: [] });
	});

	it("draws only the headline when the server sent no sponsor or promo line", async () => {
		await signedPost({ ...BODY, kind: "remind_1h", headline: "Harbor Cup starts in 1 hour.", sponsorLine: null, promoLine: null });
		expect(sent().embeds[0].data.description).toBe("Harbor Cup starts in 1 hour.");
	});

	it("answers duplicate and posts nothing when the tournament's kind was already posted", async () => {
		store.claim.mockResolvedValue(false);
		const res = await signedPost(BODY);
		expect(res.status).toBe(200);
		expect(res.body).toEqual({ data: { posted: false, duplicate: true } });
		expect(send).not.toHaveBeenCalled();
	});

	it("answers 400 with no claim for a guild with no announcements channel, or one whose channel is in another guild", async () => {
		config.findByGuildId.mockResolvedValue({ announcementsChannelId: null });
		const none = await signedPost(BODY);
		expect(none.status).toBe(400);
		expect(none.body.reason).toBe("no_announcements_channel");

		config.findByGuildId.mockResolvedValue({ announcementsChannelId: CHANNEL });
		channelGuild = "100000000000000099";
		expect((await signedPost(BODY)).status).toBe(400);
		expect(store.claim).not.toHaveBeenCalled();
		expect(send).not.toHaveBeenCalled();
	});

	it.each([
		["an extra key", { ...BODY, mention: "@everyone" }],
		["a missing key", (({ promoLine: _promo, ...rest }) => rest)(BODY)],
		["an unknown kind", { ...BODY, kind: "remind_2h" }],
		["a link off the platform's origin", { ...BODY, publicUrl: "https://evil.example/app/harbor" }],
		["a plain http link", { ...BODY, publicUrl: "http://www.companyuno.com/app/harbor" }],
		["a guild that is not an id", { ...BODY, guildId: "harbor" }],
		["a start that is not a date", { ...BODY, startsAt: "soon" }],
		["an empty headline", { ...BODY, headline: " " }],
		["a button label past Discord's 80", { ...BODY, buttonLabel: "x".repeat(81) }],
	])("refuses %s with 400 and posts nothing", async (_label, body) => {
		const res = await signedPost(body);
		expect(res.status).toBe(400);
		expect(res.body.reason).toBe("invalid_body");
		expect(store.claim).not.toHaveBeenCalled();
		expect(send).not.toHaveBeenCalled();
	});

	it("takes a staging client origin the bot's host lists, https only", async () => {
		process.env.PLATFORM_CLIENT_ORIGINS = "https://staging.example.app/, http://localhost:5173";
		expect((await signedPost({ ...BODY, publicUrl: "https://staging.example.app/app/harbor/plugin/tournament-arc/t/t-harbor" })).status).toBe(200);
		expect((await signedPost({ ...BODY, publicUrl: "http://localhost:5173/app/harbor" })).status).toBe(400);
	});

	it("gives the claim back and answers 502 when Discord refuses the send, so a retry may post", async () => {
		vi.spyOn(console, "error").mockImplementation(() => undefined);
		send.mockRejectedValue(Object.assign(new Error("Missing Permissions"), { name: "DiscordAPIError" }));
		const res = await signedPost(BODY);
		expect(res.status).toBe(502);
		expect(store.release).toHaveBeenCalledWith("t-harbor", "announce", store.claim.mock.calls[0][2]);
		// Logged by error name only: no guild id and no title in the line.
		const logged = JSON.stringify((console.error as unknown as ReturnType<typeof vi.fn>).mock.calls);
		expect(logged).not.toContain(GUILD);
		expect(logged).not.toContain("Harbor Cup");
	});
});
