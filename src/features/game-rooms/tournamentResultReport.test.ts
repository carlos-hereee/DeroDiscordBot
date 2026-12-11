import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@utils/serverApi.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("@utils/serverApi.js")>()),
	serverApi: { post: vi.fn() },
}));

import { serverApi, ServerResponseError, ServerUnreachableError } from "@utils/serverApi.js";
import { naturalHeadsUpResult, reportTournamentResult, TOURNAMENT_MATCH_RESULT_PATH } from "./tournamentResultReport.js";
import { createTable, joinTable, type HoldemTable } from "@features/games/holdemTable.js";

// ── the tournament result reporter (2026-12 item 270) ─────────────────────
// What:  which finished tables count as a natural heads up finish, the exact body posted, and a
//        post that fails never throwing into the table, a 404 staying silent, and no Discord id
//        reaching a log line. The wiring into settleOutcome is pinned in
//        roomHoldemHandlers.tournamentReport.test.ts.

type Mock = ReturnType<typeof vi.fn>;
const postMock = serverApi.post as unknown as Mock;

const WINNER = "100000000000000001";
const LOSER = "100000000000000002";

function finishedTable(userIds: string[], winnerId: string | null = userIds[0], handNumber = 4): HoldemTable {
	const table = createTable();
	for (const userId of userIds) joinTable(table, userId, userId);
	table.status = "finished";
	table.handNumber = handNumber;
	table.winnerId = winnerId;
	return table;
}

const room = (kickedIds: string[] = []) => ({ roomId: "room-7", kickedIds });

beforeEach(() => {
	vi.clearAllMocks();
	postMock.mockResolvedValue({ data: { recorded: false } });
});

describe("naturalHeadsUpResult", () => {
	it("reads a two seat finish as winner, loser and the room id", () => {
		expect(naturalHeadsUpResult(room(), finishedTable([LOSER, WINNER], WINNER))).toEqual({ winnerDiscordId: WINNER, loserDiscordId: LOSER, gameRoomId: "room-7" });
	});

	it("posts nothing for three seats, a bot seat, a removal, no hand dealt or no winner", () => {
		expect(naturalHeadsUpResult(room(), finishedTable([WINNER, LOSER, "100000000000000003"]))).toBeNull();
		expect(naturalHeadsUpResult(room(), finishedTable([WINNER, "dero-bot-red"]))).toBeNull();
		expect(naturalHeadsUpResult(room([LOSER]), finishedTable([WINNER, LOSER]))).toBeNull();
		expect(naturalHeadsUpResult(room(), finishedTable([WINNER, LOSER], WINNER, 0))).toBeNull();
		expect(naturalHeadsUpResult(room(), finishedTable([WINNER, LOSER], null))).toBeNull();
	});
});

describe("reportTournamentResult", () => {
	it("posts the natural finish once to the server's route", async () => {
		await reportTournamentResult(room(), finishedTable([WINNER, LOSER]));

		expect(postMock).toHaveBeenCalledOnce();
		expect(postMock).toHaveBeenCalledWith(TOURNAMENT_MATCH_RESULT_PATH, { winnerDiscordId: WINNER, loserDiscordId: LOSER, gameRoomId: "room-7" });
	});

	it("posts nothing for a finish that is not natural", async () => {
		await reportTournamentResult(room([LOSER]), finishedTable([WINNER, LOSER]));

		expect(postMock).not.toHaveBeenCalled();
	});

	it("never throws on a failed post, and logs by status without either Discord id", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		postMock.mockRejectedValueOnce(new ServerUnreachableError(new Error("ECONNREFUSED")));
		postMock.mockRejectedValueOnce(new ServerResponseError(500, { error: "boom" }));

		await expect(reportTournamentResult(room(), finishedTable([WINNER, LOSER]))).resolves.toBeUndefined();
		await expect(reportTournamentResult(room(), finishedTable([WINNER, LOSER]))).resolves.toBeUndefined();

		expect(warn).toHaveBeenCalledTimes(2);
		const logged = JSON.stringify(warn.mock.calls);
		expect(logged).not.toContain(WINNER);
		expect(logged).not.toContain(LOSER);
		warn.mockRestore();
	});

	it("skips a 404 quietly, since it only means the server does not serve the route yet", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
		postMock.mockRejectedValueOnce(new ServerResponseError(404, { error: "Not found" }));

		await expect(reportTournamentResult(room(), finishedTable([WINNER, LOSER]))).resolves.toBeUndefined();

		expect(warn).not.toHaveBeenCalled();
		expect(error).not.toHaveBeenCalled();
		warn.mockRestore();
		error.mockRestore();
	});
});
