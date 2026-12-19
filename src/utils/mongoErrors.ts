// ── mongoErrors ──
// What:  reads a MongoDB driver error the stores and features branch on. Today only the
//        duplicate key refusal, which a unique index raises when a second writer loses a race.
// Who:   features/timelines (the running run and the one copy per preset indexes, 2026-12 item 497).

// The driver's code for a write a unique index refused.
const DUPLICATE_KEY_CODE = 11000;

/** True when a unique index refused the write. */
export function isDuplicateKeyError(error: unknown): boolean {
	return typeof error === "object" && error !== null && (error as { code?: unknown }).code === DUPLICATE_KEY_CODE;
}
