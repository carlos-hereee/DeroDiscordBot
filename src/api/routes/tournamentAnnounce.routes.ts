import { Router, type Request, type Response } from "express";
import type { Client } from "discord.js";
import { postTournamentMessage, readTournamentPostBody } from "@features/tournament-arc/tournamentAnnounce.js";

// ── /api/platform/tournament-announce (2026-12 item 493 Phase 5, box 176) ──
// One server initiated signed POST, from nexious-server's announceTournament.ts (the host's
// Announce action and the reminder pass), per the plan's CLIENT AND BOT CONTRACT note:
//   POST / { guildId, tournamentUid, kind, title, startsAt, publicUrl, headline, buttonLabel,
//            sponsorLine, promoLine }
//     → 200 { data: { posted: true } }                     posted in the guild's announcements channel
//     → 200 { data: { posted: false, duplicate: true } }   this tournament's kind was already posted
//     → 400 for a body the guard refuses or a guild with no announcements channel
//     → 502 when Discord refused the send (the claim is given back, so a retry may post)
// Mounted after verifySignature with no ?guildId= middleware: the guild rides in the signed body,
// and the server sends only the app's own linked guild. The "platform" prefix stays off the
// server's ROK_BOT_PATH_PREFIXES, so the dashboard proxy can never ask it. Every word drawn is the
// server's; the feature module (features/tournament-arc/tournamentAnnounce.ts) holds the rules.

export function createTournamentAnnounceRouter(client: Client): Router {
	const router = Router();

	router.post("/", async (req: Request, res: Response) => {
		const body = readTournamentPostBody(req.body);
		if (!body) {
			res.status(400).json({ error: "Invalid body", reason: "invalid_body" });
			return;
		}
		try {
			const outcome = await postTournamentMessage(client, body);
			if (outcome === "posted") res.status(200).json({ data: { posted: true } });
			else if (outcome === "duplicate") res.status(200).json({ data: { posted: false, duplicate: true } });
			else if (outcome === "no_channel") res.status(400).json({ error: "This server has no announcements channel", reason: "no_announcements_channel" });
			else res.status(502).json({ error: "Discord refused the post", reason: "send_failed" });
		}
		catch (error) {
			console.error("[tournament announce route] the post could not be made", error instanceof Error ? error.name : "unknown");
			res.status(500).json({ error: "Could not post right now" });
		}
	});

	return router;
}
