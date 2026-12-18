import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ButtonInteraction } from "discord.js";

vi.mock("@db/stores/gameRoomStore.js", () => ({
	gameRoomStore: { update: vi.fn(), updateSecretIf: vi.fn(), findByRoomId: vi.fn(), addPendingJoin: vi.fn() },
}));
vi.mock("@db/stores/playerRatingStore.js", () => ({ playerRatingStore: { findForPlayers: vi.fn() } }));
vi.mock("./roomTrail.js", () => ({ roomTrail: { postMove: vi.fn() } }));
vi.mock("./roomLifecycle.js", () => ({ roomLifecycle: { finish: vi.fn() } }));
vi.mock("@features/leveling/awardXp.js", () => ({ awardXp: vi.fn() }));
vi.mock("@features/economy/deroCoins.js", () => ({ awardForResult: vi.fn() }));
vi.mock("@features/ratings/recordMatchRatings.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("@features/ratings/recordMatchRatings.js")>()),
	recordMatchRatings: vi.fn(),
}));
vi.mock("@utils/serverApi.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("@utils/serverApi.js")>()),
	serverApi: { post: vi.fn() },
}));

import { handleEndTable, handleLeaveTable, removeFromTable } from "./roomHoldemHandlers.js";
import { gameRoomStore } from "@db/stores/gameRoomStore.js";
import { roomLifecycle } from "./roomLifecycle.js";
import { serverApi } from "@utils/serverApi.js";
import { TOURNAMENT_MATCH_RESULT_PATH } from "./tournamentResultReport.js";
import { createTable, dealHand, joinTable, type HoldemTable } from "@features/games/holdemTable.js";
import type { IGameRoom } from "@db/models/GameRoom.js";

// ── the reporter's one call site (2026-12 item 270) ───────────────────────
// What:  the real Hold'em handlers with the server post mocked, so what is pinned is the wiring:
//        only settleOutcome's claimed branch reports, a natural heads up finish posts once, and a
//        three seat table, a host's End table, a table after a removal or a server departure, a
//        table with a Dero bot seat and a finish another path already claimed post nothing.

type Mock = ReturnType<typeof vi.fn>;
const storeMock = gameRoomStore as unknown as Record<"update" | "updateSecretIf" | "findByRoomId", Mock>;
const finishMock = roomLifecycle.finish as unknown as Mock;
const postMock = serverApi.post as unknown as Mock;

const A = "100000000000000001";
const B = "100000000000000002";
const C = "100000000000000003";

// A free table with its first hand dealt, so a leave down to one seat ends the tournament.
function dealtTable(userIds: string[]): HoldemTable {
	const table = createTable();
	for (const userId of userIds) joinTable(table, userId, userId);
	table.status = "playing";
	dealHand(table, () => 0.5);
	table.boardMessageId = null;
	return table;
}

const makeRoom = (table: HoldemTable, overrides: Partial<IGameRoom> = {}): IGameRoom =>
	({
		roomId: "room-1",
		guildId: "guild-1",
		game: "holdem",
		hostId: A,
		status: "playing",
		playerIds: table.seats.map((seat) => seat.userId),
		kickedIds: [],
		channelId: "ch-1",
		secret: table,
		...overrides,
	}) as unknown as IGameRoom;

function makeInteraction(userId: string): ButtonInteraction {
	return {
		guildId: "guild-1",
		guild: { members: { cache: { get: () => ({ displayName: userId }) } } },
		user: { id: userId, username: userId, globalName: userId },
		client: { channels: { fetch: vi.fn().mockResolvedValue(null) } },
		reply: vi.fn().mockResolvedValue(undefined),
		deferUpdate: vi.fn().mockResolvedValue(undefined),
		showModal: vi.fn().mockResolvedValue(undefined),
	} as unknown as ButtonInteraction;
}

// The reporter is fired and forgotten, so let its promise settle before reading the mock.
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
	vi.clearAllMocks();
	storeMock.updateSecretIf.mockResolvedValue({});
	storeMock.findByRoomId.mockResolvedValue(null);
	finishMock.mockResolvedValue(true);
	postMock.mockResolvedValue({ data: { recorded: false } });
});

describe("a natural heads up finish", () => {
	it("posts the winner, the loser and the room once when a seat leaves a two seat table", async () => {
		await handleLeaveTable(makeInteraction(A), makeRoom(dealtTable([A, B])));
		await settle();

		expect(finishMock).toHaveBeenCalledOnce();
		expect(postMock).toHaveBeenCalledOnce();
		expect(postMock).toHaveBeenCalledWith(TOURNAMENT_MATCH_RESULT_PATH, { winnerDiscordId: B, loserDiscordId: A, gameRoomId: "room-1" });
	});

	// 2026-12 item 493 Phase 4: a Turbo table is still a bracket table, so its finish still reports.
	it("posts a Turbo table's natural finish the same way", async () => {
		const table = dealtTable([A, B]);
		table.speed = "turbo";
		await handleLeaveTable(makeInteraction(A), makeRoom(table, { holdemSpeed: "turbo" }));
		await settle();

		expect(postMock).toHaveBeenCalledWith(TOURNAMENT_MATCH_RESULT_PATH, { winnerDiscordId: B, loserDiscordId: A, gameRoomId: "room-1" });
	});

	it("posts a player's own confirmed Forfeit, the voluntary leave roomDeparture passes through", async () => {
		await expect(removeFromTable(makeInteraction(A).client, makeRoom(dealtTable([A, B])), A, A, { reportsTournament: true })).resolves.toBe("removed");
		await settle();

		expect(postMock).toHaveBeenCalledOnce();
		expect(postMock).toHaveBeenCalledWith(TOURNAMENT_MATCH_RESULT_PATH, { winnerDiscordId: B, loserDiscordId: A, gameRoomId: "room-1" });
	});

	it("posts nothing when another path already won finish's claim", async () => {
		finishMock.mockResolvedValue(false);

		await handleLeaveTable(makeInteraction(A), makeRoom(dealtTable([A, B])));
		await settle();

		expect(postMock).not.toHaveBeenCalled();
	});
});

describe("finishes that never post", () => {
	it("a three seat table, even once it is down to one player", async () => {
		const table = dealtTable([A, B, C]);
		await handleLeaveTable(makeInteraction(C), makeRoom(table));
		const afterFirstLeave = storeMock.updateSecretIf.mock.calls[0][3] as HoldemTable;

		await handleLeaveTable(makeInteraction(A), makeRoom(afterFirstLeave));
		await settle();

		expect(finishMock).toHaveBeenCalledOnce();
		expect(postMock).not.toHaveBeenCalled();
	});

	it("a host's End table, which crowns the chip leader", async () => {
		await handleEndTable(makeInteraction(A), makeRoom(dealtTable([A, B])));
		await settle();

		expect(finishMock).toHaveBeenCalledOnce();
		expect(postMock).not.toHaveBeenCalled();
	});

	it("a table the host removed the opponent from", async () => {
		const table = dealtTable([A, B]);

		await expect(removeFromTable(makeInteraction(A).client, makeRoom(table, { kickedIds: [B] }), B, A)).resolves.toBe("removed");
		await settle();

		expect(finishMock).toHaveBeenCalledOnce();
		expect(postMock).not.toHaveBeenCalled();
	});

	it("a guild kick, ban or leave, which writes no kickedIds (roomDeparture's leftServer)", async () => {
		const table = dealtTable([A, B]);

		await expect(removeFromTable(makeInteraction(A).client, makeRoom(table), B, B, { reportsTournament: false })).resolves.toBe("removed");
		await settle();

		expect(finishMock).toHaveBeenCalledOnce();
		expect(postMock).not.toHaveBeenCalled();
	});

	it("a table with a Dero bot seat", async () => {
		await handleLeaveTable(makeInteraction(A), makeRoom(dealtTable([A, "dero-bot-red"])));
		await settle();

		expect(finishMock).toHaveBeenCalledOnce();
		expect(postMock).not.toHaveBeenCalled();
	});
});
