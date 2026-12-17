// Guards the words used for where Configure Onboarding's, Enable Community's and the channel
// gap's review appears (debug sitting 8b F3, owner ruling 2026-12-17). Each review posts in
// 🧭onboarding through answerInChannel, where the owner and every admin can read it, so no
// copy, changelog line or comment may call it private again. The files are read from disk
// because the CHANGELOG has no import graph and a comment is not a runtime value.
import { readFileSync } from "fs";
import path from "path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "..", "..", "..");

const FILES = [
	"CHANGELOG.md",
	"src/base/copy/packs/rok-commander.pack.ts",
	"src/base/copy/packs/general-events.pack.ts",
	"src/features/community/communityCopy.ts",
	"src/features/community/configureOnboarding.ts",
	"src/features/community/onboardingChannelGap.ts",
	"src/features/community/enableCommunity.ts",
];

// "private review", "see a private review" and a review said to be private in the same line.
const PRIVATE_REVIEW = /private review|\breview\b[^.\n]{0,40}\bprivate\b/i;

describe("the onboarding reviews are never described as private", () => {
	it.each(FILES)("%s does not call a review private", (file) => {
		const offending = readFileSync(path.join(ROOT, file), "utf-8")
			.split("\n")
			.filter((line) => PRIVATE_REVIEW.test(line));
		expect(offending).toEqual([]);
	});

	it("the changelog says where the Enable Community and Configure Onboarding reviews post", () => {
		const changelog = readFileSync(path.join(ROOT, "CHANGELOG.md"), "utf-8");
		expect(changelog).toContain("a review in `🧭onboarding`, which the owner and every admin can read, lists what will change");
		expect(changelog).toContain("A review in `🧭onboarding`, which the owner and every admin can read, shows every question");
	});
});
