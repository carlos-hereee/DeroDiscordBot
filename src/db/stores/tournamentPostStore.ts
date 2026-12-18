// src/db/stores/tournamentPostStore.ts
import { TournamentPost } from "@db/models/TournamentPost.js";

// ── Tournament post store ──
// Every DB touch for TournamentPost (see the model): claim a tournament's kind before the post,
// and release the claim when the post did not go out.

// Mongo's duplicate key error code.
const DUPLICATE_KEY_CODE = 11000;

export const tournamentPostStore = {
	/**
	 * Claim one tournament's kind. True when this call won; false when the kind was already
	 * claimed, which is the dedupe working, so the unique index's refusal answers false.
	 */
	async claim(tournamentUid: string, kind: string, now: Date): Promise<boolean> {
		try {
			await TournamentPost.create({ tournamentUid, kind, postedAt: now });
			return true;
		}
		catch (error) {
			if ((error as { code?: number })?.code === DUPLICATE_KEY_CODE) return false;
			throw error;
		}
	},

	/** Give a claim back after a post that did not go out, so the server's next ask may post. */
	async release(tournamentUid: string, kind: string, postedAt: Date): Promise<void> {
		await TournamentPost.deleteOne({ tournamentUid, kind, postedAt });
	},
};
