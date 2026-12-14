import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { FOOTER } from "./brand.js";

// ── The platform's name is "companyuno", one word, all lowercase (2026-12 item 471) ──
// What:  reads every bot source file and fails on any other spelling of the name inside a string
//        or template literal, which is where every pack line, embed footer, command description
//        and notice keeps its words. Sits beside brand.ts because FOOTER is the bot's one home for
//        the name.
// Why:   the two copy packs and a dozen feature copy files each carry the name on their own, so a
//        new line written from memory would bring the old spelling back with nothing to notice it.
// How:   each file is parsed with the TypeScript compiler rather than stripped of comments by
//        regex, because a glob such as "/app/*" inside a string reads as an open block comment to a
//        regex and hides every match after it. Comments and tests are not read: no member sees them.

const SOURCE_ROOT = join(__dirname, "..", "..");
const SOURCE_FILE = /\.ts$/;
const TEST_FILE = /\.test\.ts$/;

/** Any spelling of the name with letters touching or a run of spaces between the two words. */
const OLD_SPELLING = /company\s*uno/gi;
const TARGET_SPELLING = "companyuno";

const LITERAL_KINDS = new Set([
	ts.SyntaxKind.StringLiteral,
	ts.SyntaxKind.NoSubstitutionTemplateLiteral,
	ts.SyntaxKind.TemplateHead,
	ts.SyntaxKind.TemplateMiddle,
	ts.SyntaxKind.TemplateTail,
]);

const listSourceFiles = (path: string): string[] => {
	if (!statSync(path).isDirectory()) return SOURCE_FILE.test(path) && !TEST_FILE.test(path) ? [path] : [];
	return readdirSync(path).flatMap((entry) => listSourceFiles(join(path, entry)));
};

/** The raw text of every string and template literal in one file, comments never included. */
const literalTexts = (path: string): string[] => {
	const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
	const texts: string[] = [];
	const visit = (node: ts.Node): void => {
		if (LITERAL_KINDS.has(node.kind)) texts.push(node.getText(source));
		node.forEachChild(visit);
	};
	visit(source);
	return texts;
};

/** Every old spelling left in the bot's literals, as "file: match". */
const findOldBrandSpellings = (): string[] =>
	listSourceFiles(SOURCE_ROOT).flatMap((path) => {
		const file = relative(SOURCE_ROOT, path).split(sep).join("/");
		return literalTexts(path).flatMap((text) =>
			[...text.matchAll(OLD_SPELLING)]
				.map((match) => match[0])
				.filter((spelling) => spelling !== TARGET_SPELLING)
				.map((spelling) => `${file}: ${spelling}`),
		);
	});

describe("brand name guard", () => {
	it("signs every embed with the lowercase name", () => {
		expect(FOOTER).toBe(TARGET_SPELLING);
	});

	it("names the platform companyuno in every bot string", () => {
		expect(findOldBrandSpellings()).toEqual([]);
	});
});
