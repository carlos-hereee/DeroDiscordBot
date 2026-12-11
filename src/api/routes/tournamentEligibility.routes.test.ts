import { describe, it, expect, vi, beforeEach } from "vitest";
import request from "supertest";
import express from "express";
import { createHmac } from "crypto";

// ── /api/platform/tournament-eligibility route tests (2026-12 item 270) ──
// Mounts the REAL verifySignature in front of the router, the order server.ts uses, because the
// signature is this route's whole gate: it takes no guildId and answers for any Discord member.
// Strict mode is on, so an unsigned request cannot fall back to the shared api key. The rule
// itself is mocked here; it is pinned in features/ratings/tournamentEligibility.test.ts.

const { SECRET, API_KEY } = vi.hoisted(() => ({
	SECRET: "test-secret-at-least-32-chars-long-padding",
	API_KEY: "test-api-key",
}));
const MOUNT = "/api/platform/tournament-eligibility";
const ENTRANT = "100000000000000009";

vi.mock("@utils/config.js", () => ({
	dashboardSigningSecret: SECRET,
	dashboardApiKey: API_KEY,
	requireSignedRequests: true,
}));
vi.mock("@features/ratings/tournamentEligibility.js", () => ({ checkTournamentEligibility: vi.fn() }));

import { buildCanonicalString, hashBody } from "@utils/canonicalRequest.js";
import { verifySignature } from "@api/middleware/verifySignature.js";
import { checkTournamentEligibility } from "@features/ratings/tournamentEligibility.js";
import { createTournamentEligibilityRouter } from "./tournamentEligibility.routes.js";
import type { Client } from "discord.js";

const checkMock = vi.mocked(checkTournamentEligibility);
const CLIENT = { user: { id: "bot-1" } } as unknown as Client;

// Mirrors server.ts: raw body capture, then the signature gate, then the router.
function buildApp() {
	const app = express();
	app.use(
		express.json({
			verify: (req, _res, buf) => {
				(req as express.Request).rawBody = buf.toString("utf8");
			},
		})
	);
	app.use(verifySignature);
	app.use(MOUNT, createTournamentEligibilityRouter(CLIENT));
	return app;
}

function signedPost(body: unknown) {
	const text = JSON.stringify(body);
	const timestamp = String(Date.now());
	const canonical = buildCanonicalString({ method: "POST", path: MOUNT, query: "", timestamp, bodyHash: hashBody(text) });
	return request(buildApp())
		.post(MOUNT)
		.set({
			"content-type": "application/json",
			"x-api-key": API_KEY,
			"x-timestamp": timestamp,
			"x-signature": createHmac("sha256", SECRET).update(canonical, "utf8").digest("hex"),
		})
		.send(text);
}

beforeEach(() => {
	vi.clearAllMocks();
	checkMock.mockResolvedValue({ eligible: true, guildName: "Rated Kingdom", tag: "KING" });
});

describe("POST /api/platform/tournament-eligibility", () => {
	it("refuses an unsigned request, even one carrying the shared api key", async () => {
		const res = await request(buildApp()).post(MOUNT).set("x-api-key", API_KEY).send({ discordUserId: ENTRANT });
		expect(res.status).toBe(401);
		expect(checkMock).not.toHaveBeenCalled();
	});

	it("answers 400 for a missing id, an id that is not a Discord id, or an extra key", async () => {
		for (const body of [{}, { discordUserId: "abc" }, { discordUserId: ENTRANT, guildId: "1" }]) {
			const res = await signedPost(body);
			expect(res.status).toBe(400);
		}
		expect(checkMock).not.toHaveBeenCalled();
	});

	it("answers the eligible verdict in the data envelope", async () => {
		const res = await signedPost({ discordUserId: ENTRANT });
		expect(res.status).toBe(200);
		expect(res.body).toEqual({ data: { eligible: true, guildName: "Rated Kingdom", tag: "KING" } });
		expect(checkMock).toHaveBeenCalledWith(CLIENT, ENTRANT);
	});

	it("answers the refusal in the data envelope", async () => {
		checkMock.mockResolvedValue({ eligible: false });
		const res = await signedPost({ discordUserId: ENTRANT });
		expect(res.status).toBe(200);
		expect(res.body).toEqual({ data: { eligible: false } });
	});

	it("answers 500 without the id in its log when the read fails, so the platform fails closed", async () => {
		const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
		checkMock.mockRejectedValue(new Error(`Unknown User ${ENTRANT}`));

		const res = await signedPost({ discordUserId: ENTRANT });

		expect(res.status).toBe(500);
		expect(JSON.stringify(logged.mock.calls)).not.toContain(ENTRANT);
		logged.mockRestore();
	});
});
