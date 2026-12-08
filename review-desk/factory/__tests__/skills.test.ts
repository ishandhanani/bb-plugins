import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { factorySkills } from "../../factory-skills-host.ts";

describe("factorySkills: repository skills", () => {
  let tmp = "";
  let repo = "";
  let sha = "";
  const home = process.env.HOME;

  before(() => {
    tmp = mkdtempSync(join(tmpdir(), "rd-skills-"));
    process.env.HOME = join(tmp, "home");
    repo = join(tmp, "repo");
    mkdirSync(join(repo, "skills", "graham-code-review"), { recursive: true });
    writeFileSync(join(repo, "skills", "graham-code-review", "SKILL.md"), "---\nname: graham-code-review\ndescription: Review rules.\n---\n");
    // ai-dynamo/dynamo since #19142: the skills live in skills/, and .agents/skills is a link to it.
    mkdirSync(join(repo, ".agents"));
    symlinkSync("../skills", join(repo, ".agents", "skills"));
    writeFileSync(join(repo, "AGENTS.md"), "# Rules\n");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
    git("init", "-q");
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
    sha = git("rev-parse", "HEAD");
  });

  after(() => {
    process.env.HOME = home;
    rmSync(tmp, { recursive: true, force: true });
  });

  const resolve = () => factorySkills({ repoPath: repo, remote: null, owner: "o", repo: "r", personal: [], changedPaths: ["src/a.rs"], sha });

  it("finds skills in skills/ when .agents/skills is a link", async () => {
    const out = await resolve();
    assert.deepEqual(out.repo.map((s) => s.name), ["graham-code-review"]);
    assert.equal(out.agents.length, 1);
  });

  it("extracts again when a cached export has no skills folder", async () => {
    const root = join(process.env.HOME!, ".review-desk", "skills", "o__r", sha.slice(0, 12));
    rmSync(join(root, "skills"), { recursive: true, force: true });
    const out = await resolve();
    assert.deepEqual(out.repo.map((s) => s.name), ["graham-code-review"]);
  });
});
