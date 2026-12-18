import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, NewsChannel, TextChannel, type Client, type MessageCreateOptions } from "discord.js";
import { BOT_CONSTANTS } from "@base/constants/BOT_CONSTANTS.js";
import { COLORS } from "@base/copy/brand.js";
import { guildConfigStore } from "@db/stores/guildConfigStore.js";
import { tournamentPostStore } from "@db/stores/tournamentPostStore.js";
import { isSnowflake, strictBody } from "@api/utils/bodyGuards.js";

// ── tournamentAnnounce (2026-12 item 493 Phase 5, box 176) ──
// What:  draws one Tournament Arc post the platform asked for, the announcement or a reminder, in
//        the host's server: the server's finished headline, its sponsor and promo lines when it
//        sent them, and one link button to the public bracket page, in the guild's configured
//        announcements channel, pinging nobody.
// Who:   api/routes/tournamentAnnounce.routes.ts, for nexious-server's announceTournament.ts (the
//        host's Announce action and the reminder pass), signed, through postBotData.
// Does NOT: write a word of its own (every line comes from the server's tournamentPostCopy.ts, the
//        owner's approved text), choose the guild (the server sends the app's linked guild), choose
//        the channel beyond the guild's own announcements channel, or log the guild with the title.
// How:   ① the body is checked: exactly the contract's ten keys, a link on the platform's own
//        origin (grade R9); ② the guild's announcements channel is found, or the answer is no
//        channel; ③ the tournament's kind is claimed in TournamentPost BEFORE the send, so a second
//        ask posts nothing; ④ a send that fails gives the claim back.

export type TournamentPostKind = (typeof BOT_CONSTANTS.TOURNAMENT_POSTS.KINDS)[number];

/** The request body, exactly the CLIENT AND BOT CONTRACT note's ten keys. */
export interface TournamentPostBody {
	guildId: string;
	tournamentUid: string;
	kind: TournamentPostKind;
	title: string;
	startsAt: string;
	publicUrl: string;
	headline: string;
	buttonLabel: string;
	sponsorLine: string | null;
	promoLine: string | null;
}

/** What one ask came to: posted, already posted, no channel to post in, or a send Discord refused. */
export type TournamentPostOutcome = "posted" | "duplicate" | "no_channel" | "send_failed";

const BODY_KEYS = ["guildId", "tournamentUid", "kind", "title", "startsAt", "publicUrl", "headline", "buttonLabel", "sponsorLine", "promoLine"] as const;

const POSTS = BOT_CONSTANTS.TOURNAMENT_POSTS;

const isText = (value: unknown, max: number): value is string => typeof value === "string" && value.trim().length > 0 && value.length <= max;

const isOptionalLine = (value: unknown): value is string | null => value === null || isText(value, POSTS.EXTRA_LINE_MAX);

const isKind = (value: unknown): value is TournamentPostKind => (POSTS.KINDS as readonly unknown[]).includes(value);

const isIsoDate = (value: unknown): value is string => typeof value === "string" && !Number.isNaN(new Date(value).getTime());

/**
 * The origins a post's button may open: the platform's own, plus any https origin the bot's host
 * lists in PLATFORM_CLIENT_ORIGINS (a staging client). Read at call time so a host change needs no
 * code; a listed origin that is not https is ignored, never trusted.
 */
export function platformOrigins(env: NodeJS.ProcessEnv = process.env): string[] {
	const extra = (env.PLATFORM_CLIENT_ORIGINS ?? "")
		.split(",")
		.map((entry) => entry.trim().replace(/\/+$/, ""))
		.filter((entry) => entry.startsWith("https://"));
	return [...POSTS.PLATFORM_ORIGINS, ...extra];
}

/** True for an https link whose origin is the platform's own (grade R9). */
export function isPlatformUrl(value: unknown, origins: readonly string[] = platformOrigins()): value is string {
	if (typeof value !== "string" || value.length > POSTS.URL_MAX) return false;
	try {
		const url = new URL(value);
		return url.protocol === "https:" && origins.includes(url.origin);
	}
	catch {
		return false;
	}
}

/** The body when it is exactly the contract's ten keys, each of its type, else null (a 400). */
export function readTournamentPostBody(raw: unknown, origins: readonly string[] = platformOrigins()): TournamentPostBody | null {
	const body = strictBody(raw, BODY_KEYS);
	if (!body || !BODY_KEYS.every((key) => key in body)) return null;
	const valid =
		isSnowflake(body.guildId) &&
		isText(body.tournamentUid, POSTS.TOURNAMENT_UID_MAX) &&
		isKind(body.kind) &&
		isText(body.title, POSTS.TITLE_MAX) &&
		isIsoDate(body.startsAt) &&
		isPlatformUrl(body.publicUrl, origins) &&
		isText(body.headline, POSTS.HEADLINE_MAX) &&
		isText(body.buttonLabel, POSTS.BUTTON_LABEL_MAX) &&
		isOptionalLine(body.sponsorLine) &&
		isOptionalLine(body.promoLine);
	return valid ? (body as unknown as TournamentPostBody) : null;
}

/** The message: the headline, then the sponsor and promo lines it carries, and one link button. Pings nobody. */
export function buildTournamentPostMessage(body: TournamentPostBody): MessageCreateOptions {
	const lines = [body.headline, body.sponsorLine, body.promoLine].filter((line): line is string => line !== null);
	const embed = new EmbedBuilder().setDescription(lines.join("\n\n")).setColor(COLORS.ANNOUNCEMENTS);
	const button = new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel(body.buttonLabel).setURL(body.publicUrl);
	return {
		embeds: [embed],
		components: [new ActionRowBuilder<ButtonBuilder>().addComponents(button)],
		// The title and the lines are host typed, so nothing in them may ping anyone.
		allowedMentions: { parse: [], roles: [], users: [] },
	};
}

// The guild's announcements channel, or null when it has none, it is gone, or it is not in the
// guild the post names (a stale config must never carry one server's post into another).
async function announcementsChannelOf(client: Client, guildId: string): Promise<TextChannel | NewsChannel | null> {
	const config = await guildConfigStore.findByGuildId(guildId);
	if (!config?.announcementsChannelId) return null;
	const channel = await client.channels.fetch(config.announcementsChannelId).catch(() => null);
	if (!(channel instanceof TextChannel || channel instanceof NewsChannel)) return null;
	return channel.guildId === guildId ? channel : null;
}

/** Post one tournament's kind once: ②, ③ and ④ above. Throws only for a database failure. */
export async function postTournamentMessage(client: Client, body: TournamentPostBody, now = new Date()): Promise<TournamentPostOutcome> {
	const channel = await announcementsChannelOf(client, body.guildId);
	if (!channel) return "no_channel";
	if (!(await tournamentPostStore.claim(body.tournamentUid, body.kind, now))) return "duplicate";
	try {
		await channel.send(buildTournamentPostMessage(body));
		return "posted";
	}
	catch (error) {
		// Logged by error name only: neither the guild nor the title goes in a log line.
		console.error("[tournament announce] the post was not sent", { kind: body.kind, error: error instanceof Error ? error.name : "unknown" });
		await tournamentPostStore.release(body.tournamentUid, body.kind, now).catch(() => undefined);
		return "send_failed";
	}
}
