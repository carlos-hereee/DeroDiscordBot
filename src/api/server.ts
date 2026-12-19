import express from "express";
import type { Server } from "http";
import cors from "cors";
import { Client } from "discord.js";
import { verifySignature } from "./middleware/verifySignature.js";
import { apiErrorHandler } from "./middleware/apiErrorHandler.js";
import { createEventsRouter } from "./routes/events.routes.js";
import { createAnnounceRouter, createStandaloneGoLiveRouter } from "./routes/announce.routes.js";
import { healthRouter } from "./routes/health.routes.js";
import { createLeaderboardRouter } from "./routes/leaderboard.routes.js";
import { createPlayersRouter } from "./routes/players.routes.js";
import { remindersRouter } from "./routes/reminders.routes.js";
import { createScheduleRouter } from "./routes/schedule.routes.js";
import { createLeaderboardTrackingRouter } from "./routes/leaderboardTracking.routes.js";
import { createAutoHealRouter } from "./routes/autoHeal.routes.js";
import { createPairingRouter } from "./routes/pairing.routes.js";
import { createPlatformAnalyticsRouter } from "./routes/platformAnalytics.routes.js";
import { createTournamentEligibilityRouter } from "./routes/tournamentEligibility.routes.js";
import { createTournamentAnnounceRouter } from "./routes/tournamentAnnounce.routes.js";
import { createGameRoomsRouter } from "./routes/gameRooms.routes.js";
import { createStreamerRouter } from "./routes/streamer.routes.js";
import { createCreatorLabRouter } from "./routes/creatorLab.routes.js";
import { brainBodyErrorHandler, createBrainRouter } from "./routes/brain.routes.js";
import { createMeetingSummaryRouter } from "./routes/meetingSummary.routes.js";
import { createMeetingsRouter } from "./routes/meetings.routes.js";
import { createTodosRouter } from "./routes/todos.routes.js";
import { createTimelinesRouter } from "./routes/timelines.routes.js";
import { dashboardOrigin, port } from "@utils/config.js";
import { LOG_MESSAGES } from "@base/constants/log-messages.js";

// the Discord client is a dependency because the events router has one route
// (POST /api/events/:eventId/test-reminder) that needs to post to a channel.
// the rest of the API is pure DB reads/writes and does not touch the client.
export function startApiServer(client: Client): Server {
	const app = express();

	// Parse JSON bodies. The verify callback captures the exact raw UTF-8 bytes BEFORE
	// JSON.parse normalizes them, which verifySignature needs to recompute the HMAC the
	// dashboard proxy stamped onto the request. Re-serializing req.body after parsing would
	// drift on whitespace, key order, and number formatting.
	app.use(
		express.json({
			verify: (req, _res, buf) => {
				(req as express.Request).rawBody = buf.toString("utf8");
			},
		})
	);

	// allow your portfolio website to call the API
	// replace with your actual portfolio domain in production
	app.use(cors({ origin: dashboardOrigin }));

	// Health checks.
	// What: two paths that return the same payload. Root /health is the
	//   classic platform probe (Railway/Render watchdogs hit this). /api/health
	//   exists so the dashboard's plugin proxy, which prepends /api to every
	//   forwarded path, can reach it without the bot having to special-case
	//   the "health" wildcard on the proxy side.
	// Who: Railway/Render deploy infra hits /health. The Company Uno plugin
	//   proxy (forwardToBot.ts) hits /api/health when PluginSettings's Test
	//   Connection button calls checkHealth().
	// When: on deploy boot loop + on every owner-initiated Test Connection click.
	// Where: mounted BEFORE verifySignature so neither path requires an HMAC
	//   signature or API key. Health is public by design, returning "ok" from
	//   an unauthenticated probe leaks nothing, and requiring a signature would
	//   defeat the whole point of a liveness check.
	// How: one shared handler, two mount points. Keep the body identical so
	//   downstream consumers do not need to branch on which URL they hit.
	const healthHandler = (_: express.Request, res: express.Response) => res.json({ status: "ok" });
	app.get("/health", healthHandler);
	app.get("/api/health", healthHandler);

	// /brain, the launcher's local Dero (the brain) polling for tasks and
	// answering them. Mounted BEFORE verifySignature on purpose: it is not
	// dashboard traffic, it signs with its own DERO_BRAIN_KEY through
	// verifyBrainSignature inside the router, and there is no api key fallback.
	// It is never added to the server's ROK_BOT_PATH_PREFIXES, so the platform
	// proxy cannot reach it. The error handler right after it answers bodies
	// express.json refused, signature first.
	// The meeting summary pair (2026-11 item 388) mounts first, because the brain router's
	// catch all would answer its paths 404; it signs the same way, with no api key fallback.
	app.use("/brain/meeting-summary", createMeetingSummaryRouter({ client }));
	app.use("/brain", createBrainRouter());
	app.use("/brain", brainBodyErrorHandler);

	// All /api routes below this point require a valid HMAC signature from the dashboard proxy.
	// During the rollout window verifySignature falls back to plain API-key auth if signing
	// headers are absent or the secret is not yet configured, see the middleware comment for
	// the exact fall-through rules. Health routes above are intentionally outside this gate.
	app.use(verifySignature);

	// routes
	app.use("/api/events", createEventsRouter(client));
	// Go-live-now sits as a sibling router under the same /api/events mount so its
	// route shape (POST /:eventId/go-live-now) lives next to the persisted-event
	// CRUD without forcing the events router to take on transient announcements.
	// Unmatched paths in the events router fall through to this one in mount order.
	app.use("/api/events", createAnnounceRouter(client));
	// /api/health/guild is the guild-aware Test Connection endpoint. It lives
	// AFTER verifySignature on purpose so a probing attacker cannot enumerate
	// which guildIds the bot has configs for. The unauthenticated /health and
	// /api/health liveness probes mounted above remain public for Railway/Render.
	app.use("/api/health", healthRouter);
	// Leaderboard and players are now factories because both routes enrich
	// stored PlayerActivity rows with each warrior's CURRENT per guild
	// nickname at read time (see api/utils/enrichWithNicknames.ts). The
	// nickname lookup needs the live Discord client to resolve GuildMember
	// objects, so we inject the client here the same way createEventsRouter
	// receives it for the test fire route.
	app.use("/api/leaderboard", createLeaderboardRouter(client));
	app.use("/api/players", createPlayersRouter(client));
	app.use("/api/reminders", remindersRouter);
	// Game room history for the dashboard. No client injection: unlike leaderboard
	// and players it does not enrich rows with live nicknames, because a room row
	// already carries the ids the dashboard needs and the match is over by the time
	// it is listed.
	app.use("/api/game-rooms", createGameRoomsRouter());
	// /api/streamer, the Dero Live stream companion's read-only recent-activity
	// summary (counts and highlights from leveling plus active events, never a
	// transcript). Behind verifySignature like every /api route; the platform
	// side additionally allowlists the "streamer" prefix on the general-events
	// proxy entry ONLY. No client injection: pure DB reads.
	app.use("/api/streamer", createStreamerRouter());
	// Schedule-level pause/resume for the Command Center button. Separate
	// router from the per-event pause that lives in events.routes, the
	// guild-wide flag has different semantics than the per-event flag.
	// /api/meetings and /api/todos, the dashboard's Meetings tab (2026-11 item 388 Phase 5a):
	// guild scoped reads and writes through the same feature functions Discord's buttons call,
	// which need the client to redraw the cards. The server forwards both prefixes for
	// rok-commander and general-events, never as public reads, because they hold guild data.
	app.use("/api/meetings", createMeetingsRouter(client));
	app.use("/api/todos", createTodosRouter(client));
	// /api/timelines, the Events page's Timelines section (2026-12 item 497): guild scoped,
	// forwarded by the server for both plugins and never as a public read; a start and a stop
	// need the client to refresh the schedule board.
	app.use("/api/timelines", createTimelinesRouter(client));
	app.use("/api/schedule", createScheduleRouter());
	// Standalone /api/go-live-now (no eventId) for the Command Center
	// Go Live button. The event-bound version remains mounted under
	// /api/events/:eventId/go-live-now via createAnnounceRouter.
	app.use("/api/go-live-now", createStandaloneGoLiveRouter(client));
	// /api/leaderboard-tracking, HTTP twin of the slash command for the
	// Command Center leaderboard pause/continue button.
	app.use("/api/leaderboard-tracking", createLeaderboardTrackingRouter());
	// /api/auto-heal, HTTP twin of /server auto-heal for the Settings
	// tab toggle. Same idempotency + payload shape as leaderboard-tracking.
	app.use("/api/auto-heal", createAutoHealRouter());
	// /api/pairing, exchanges a one-time claim code (issued + DM'd on
	// guildCreate in Phase 1 of FUTURE_PLANS item 63) for guildId +
	// ownerUserId so the platform server can bind this Discord guild into
	// the user's pluginConfig. Unlike every other /api/* route this one does
	// NOT take ?guildId= because the code IS the discriminator, the
	// platform does not yet know the guildId at redemption time. Still
	// behind verifySignature because the signed proxy is the only caller.
	app.use("/api/pairing", createPairingRouter());
	// /api/platform/render-analytics, the platform wide render analytics report
	// for Dero's Castle (2026-10 item 244). Like pairing it takes no ?guildId=,
	// because the rows belong to no guild. Its one caller is the server's own
	// botApiClient, never the plugin proxy, so "platform" stays off the server's
	// ROK_BOT_PATH_PREFIXES allowlist. The client rides in for its ratings block,
	// whose server boards read the server tag each rated player wears.
	app.use("/api/platform/render-analytics", createPlatformAnalyticsRouter(client));
	// /api/platform/tournament-eligibility, whether one Discord member may enter a Tournament Arc
	// bracket gated to rated servers (2026-12 item 270). Server initiated like render analytics, with
	// no ?guildId= because the answer belongs to a person, and off ROK_BOT_PATH_PREFIXES for the same
	// reason. The client rides in to read the member's server tag fresh.
	app.use("/api/platform/tournament-eligibility", createTournamentEligibilityRouter(client));
	// /api/platform/tournament-announce, a Tournament Arc announcement or reminder in the host's own
	// server (2026-12 item 493 Phase 5). Server initiated, the guild in the signed body (the app's
	// linked guild, chosen by the server), and off ROK_BOT_PATH_PREFIXES like its siblings.
	app.use("/api/platform/tournament-announce", createTournamentAnnounceRouter(client));
	// /api/creator-lab, Dero: Creator Lab's link code redeem and analysis DM (2026-11 item 283
	// Phase 4). Server initiated like render analytics, with no ?guildId= because a Creator Lab link
	// belongs to a person, and "creator-lab" stays off the server's ROK_BOT_PATH_PREFIXES so the
	// platform proxy can never reach it. The client rides in to send the DM.
	app.use("/api/creator-lab", createCreatorLabRouter(client));

	// Last, so every error above it (a malformed body included) answers a bare JSON status
	// instead of Express's default page, which shows a stack trace outside production.
	app.use(apiErrorHandler);

	// Return the Server handle so main.ts can close it during graceful shutdown
	// (stop accepting new requests before the Discord client and Mongo connection
	// are torn down).
	return app.listen(port, () => {
		console.log(LOG_MESSAGES.api.serverRunning(port));
	});
}
