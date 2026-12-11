import { Router, type Request, type Response } from "express";
import type { Client } from "discord.js";
import { isSnowflake, strictBody } from "../utils/bodyGuards.js";
import { checkTournamentEligibility } from "@features/ratings/tournamentEligibility.js";

// ── /api/platform/tournament-eligibility (2026-12 item 270, the January 23 hold em tournament) ──
// One server initiated signed POST, from nexious-server's checkServerEligibility.ts when an entrant
// joins a Tournament Arc bracket its host gated to rated servers:
//   POST / { discordUserId } → { data: { eligible: true, guildName, tag } } or { data: { eligible: false } }
//                              400 for a body that is not exactly one Discord id; 500 when Discord or
//                              the database could not be read, which the server fails closed.
// Mounted after verifySignature and, like render analytics and the Creator Lab routes, without
// ?guildId=: the answer belongs to one person, not a guild, so the signature is the whole gate. The
// "platform" prefix stays off the server's ROK_BOT_PATH_PREFIXES, so the dashboard proxy can never
// ask it. Never logs the id.

const BODY_KEYS = ["discordUserId"] as const;

export function createTournamentEligibilityRouter(client: Client): Router {
	const router = Router();

	router.post("/", async (req: Request, res: Response) => {
		const body = strictBody(req.body, BODY_KEYS);
		const discordUserId = body?.discordUserId;
		if (!isSnowflake(discordUserId)) {
			res.status(400).json({ error: "Invalid body", detail: "discordUserId must be a Discord user id and the only key" });
			return;
		}
		try {
			res.status(200).json({ data: await checkTournamentEligibility(client, discordUserId) });
		}
		catch (error) {
			console.error("[tournament eligibility route] the eligibility read failed", error instanceof Error ? error.name : "unknown");
			res.status(500).json({ error: "Could not read the entrant's server right now" });
		}
	});

	return router;
}
