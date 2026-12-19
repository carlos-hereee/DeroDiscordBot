import { describe, it, expect } from "vitest";
import { TimelineRun } from "./TimelineRun.js";

// ── TimelineRun schema ──────────────────────────────────────────────────────
// SCHEMA assertions, in the pattern ChipGift.test.ts set. The partial unique index is what
// keeps one running start per timeline while stopped and failed runs stay as history.

type DeclaredIndex = [Record<string, unknown>, Record<string, unknown>];
const indexes = TimelineRun.schema.indexes() as unknown as DeclaredIndex[];

describe("TimelineRun schema", () => {
	it("allows one running run per timeline, and leaves stopped and failed runs out of that rule", () => {
		const unique = indexes.find(([, options]) => options.unique === true);
		expect(unique?.[0]).toEqual({ timelineId: 1 });
		expect(unique?.[1].partialFilterExpression).toEqual({ status: "running" });
	});

	it("refuses a status it does not know", () => {
		const run = new TimelineRun({ runId: "r", timelineId: "t", guildId: "g", anchors: { start: new Date() }, status: "paused", startedAt: new Date() });
		expect(run.validateSync()?.errors.status).toBeDefined();
	});
});
