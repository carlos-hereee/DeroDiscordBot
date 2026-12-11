import type { IGameRoom } from "@db/models/GameRoom.js";
import type { HoldemTable } from "@features/games/holdemTable.js";
import { serverApi, ServerResponseError } from "@utils/serverApi.js";
import { isBotSeatId } from "./botSeat.js";

// ── tournamentResultReport (2026-12 item 270, the January 23 hold em tournament) ──
// What:  tells nexious-server who won a naturally finished heads up Hold'em table, so a Tournament
//        Arc bracket whose host turned automatic hold em results on can record the match. Bot to
//        server (the Platform to bot contract, Direction B):
//          POST /api/tournament-arc/bot/match-result { winnerDiscordId, loserDiscordId, gameRoomId }
//            → 200 { data: { recorded: true, tournamentUid, matchId } } or { data: { recorded: false } }
// Who:   roomHoldemHandlers.settleOutcome, ONLY in the branch that won roomLifecycle.finish's claim,
//        fire and forget. Never closeTable: the host's End table crowns the chip leader, so a host
//        ahead on chips could end the table to win the match.
// Why:   the server decides everything (which tournament, which match, whether the pair is in one
//        at all, idempotency by gameRoomId), so the bot posts every natural heads up finish and
//        reads nothing back. Most posts answer recorded false, which is the normal case.
//        Never logs a Discord id: these are the ids of every heads up table on the network.

export const TOURNAMENT_MATCH_RESULT_PATH = "/api/tournament-arc/bot/match-result";

/** The body the server's strict schema reads (botMatchResultBodySchema in recordBotMatchResult.ts), hand mirrored. */
export interface TournamentMatchResult {
	winnerDiscordId: string;
	loserDiscordId: string;
	gameRoomId: string;
}

/**
 * The result to report for a finished table, or null when the finish is not a natural heads up one
 * (AFK decision 2026-12-11): exactly two seats, neither a Dero bot seat, nobody removed by the host
 * (room.kickedIds empty, since the host could remove an opponent to win), at least one hand dealt,
 * and a winner. The caller has already won finish's claim, which only a played out, forfeit or
 * timed out end reaches through settleOutcome.
 */
export function naturalHeadsUpResult(room: Pick<IGameRoom, "roomId" | "kickedIds">, table: Pick<HoldemTable, "seats" | "handNumber" | "winnerId">): TournamentMatchResult | null {
	if (table.seats.length !== 2 || table.handNumber <= 0 || !table.winnerId) return null;
	if ((room.kickedIds ?? []).length > 0) return null;
	if (table.seats.some((seat) => isBotSeatId(seat.userId))) return null;
	const loser = table.seats.find((seat) => seat.userId !== table.winnerId);
	if (!loser) return null;
	return { winnerDiscordId: table.winnerId, loserDiscordId: loser.userId, gameRoomId: room.roomId };
}

/**
 * Posts a natural heads up finish to the server. Never throws into the table: a failure is logged
 * by status only, and a 404 is skipped quietly, because it only means the server does not serve
 * the route yet (the contract's release order puts the server first, but a bot ahead of it must
 * stay silent rather than log every table).
 */
export async function reportTournamentResult(room: Pick<IGameRoom, "roomId" | "kickedIds">, table: Pick<HoldemTable, "seats" | "handNumber" | "winnerId">): Promise<void> {
	const result = naturalHeadsUpResult(room, table);
	if (!result) return;
	try {
		await serverApi.post<unknown>(TOURNAMENT_MATCH_RESULT_PATH, result);
	}
	catch (error) {
		if (error instanceof ServerResponseError && error.status === 404) return;
		const status = error instanceof ServerResponseError ? error.status : null;
		console.warn("[tournament result report] posting a heads up Hold'em result failed", { status, reason: error instanceof Error ? error.name : "unknown" });
	}
}
