// src/db/models/TournamentPost.ts
import mongoose from "mongoose";

// ── TournamentPost ──
// One row per Tournament Arc post Dero made in a host's server (2026-12 item 493 Phase 5): the
// bot's own dedupe per tournament and kind, behind the platform server's claim log. The server
// claims a kind before it asks and releases it on any answer but 200, so a post whose 200 was
// lost in transit is asked again; this row is what answers that second ask "already posted"
// instead of posting twice. Written and read only by features/tournament-arc/tournamentAnnounce.ts
// through tournamentPostStore.
//
// It holds the tournament's uid, the kind and when, and nothing else: no guild, no title, no text.

export interface ITournamentPost {
	tournamentUid: string;
	kind: string;
	postedAt: Date;
}

const tournamentPostSchema = new mongoose.Schema<ITournamentPost>({
	tournamentUid: { type: String, required: true },
	kind: { type: String, required: true },
	postedAt: { type: Date, required: true },
});

// ⚠️ REQUIRED. The claim is an insert, and this constraint is what makes two asks for the same
// tournament and kind land on one row: the second insert collides and posts nothing.
tournamentPostSchema.index({ tournamentUid: 1, kind: 1 }, { unique: true });

export const TournamentPost = mongoose.model<ITournamentPost>("TournamentPost", tournamentPostSchema);
