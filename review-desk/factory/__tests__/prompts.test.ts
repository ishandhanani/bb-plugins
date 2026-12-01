import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { babysitPrompt, ciGuide, loadFactoryFiles, type BabysitContext } from "../../factory-prompts.ts";

const DIR = fileURLToPath(new URL("../..", import.meta.url));
const FILES = loadFactoryFiles(DIR);
const SGLANG_GUIDE = readFileSync(join(DIR, "ci", "sgl-project__sglang.md"), "utf8").trim();

describe("a repository's CI guide", () => {
  it("is the file the skills map names for the repository", () => {
    assert.equal(ciGuide(FILES, "sgl-project", "sglang"), SGLANG_GUIDE);
    assert.match(ciGuide(FILES, "ai-dynamo", "dynamo") ?? "", /every required check green/);
  });

  it("is its upstream's for a fork (sameAs)", () => {
    assert.equal(ciGuide(FILES, "ishandhanani", "sglang"), SGLANG_GUIDE);
    assert.equal(ciGuide(FILES, "ishandhanani", "dynamo"), ciGuide(FILES, "ai-dynamo", "dynamo"));
  });

  it("is null for a repository the map does not list, or whose guide file is missing", () => {
    assert.equal(ciGuide(FILES, "someone", "else"), null);
    const missing = { ...FILES, skills: { ...FILES.skills, repos: { "a/b": { ci: { guide: "ci/a__b.md", act: "mine" as const } } } } };
    assert.equal(ciGuide(missing, "a", "b"), null);
  });

  it("reaches the babysit prompt the same way", () => {
    const c: BabysitContext = { owner: "ishandhanani", repo: "sglang", number: 7, headSha: "aaaa1111", baseRef: "main", pass: 1, maxPasses: 10, failing: [], conflicting: false, canAct: true, mine: false, skills: "(none)" };
    assert.ok(babysitPrompt(FILES, c).includes(SGLANG_GUIDE));
    assert.match(babysitPrompt(FILES, { ...c, owner: "someone", repo: "else" }), /this repository has no CI guide; go by its skills and its contribution guide/);
  });
});
