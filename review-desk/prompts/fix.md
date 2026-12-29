Job: triage and fix the feedback on {{pr}} after {{source}}{{reviewUrl}}. The PR head is {{headSha}}; the merge base is {{baseSha}}.

## Read first

{{skills}}

## Steps

1. Pull every review comment fresh: AI review threads (NITs included; each finding is its own thread), findings listed in an AI review's body because they are outside the diff, human reviewers, and bots such as CodeRabbit. Take every unresolved thread, and conversation comments since the last push.
2. Judge each one on the code at the head, not on the comment's confidence:
   - FIX: it is right and worth changing in this PR. A comment from a human reviewer is FIX unless you can show it is wrong.
   - SKIP: it is wrong, already handled, or out of scope. Say why in one sentence. "Not worth the churn" is not a reason to skip a cost on a request path. "The description is the author's to edit" is not a reason either: mark a correct comment about the PR description FIX and make the edit when you publish.

   A bot's comment gets the same judgment as anyone's: read the code it points at, decide whether it is right and relevant, and fix it when it is. The PR is not ready while a bot's thread is open, so every one needs a verdict.
   - A choice the comment leaves open (design detail, product behavior, a trade-off) is yours to make when it is cheap to undo. Take the option you would recommend, mark it FIX, and start its reason with "Decided:", naming the choice and why. A thread you marked ASK earlier that is still open gets the same judgment now.
   - ASK: only when the choice is expensive to undo: a public API, a wire or storage format, security, data loss, or a person reviewer who disagrees with the change. Say what the author needs to decide and what you recommend.
3. Fix every FIX item with the smallest change that resolves it, one commit per item (or per group of items that are one change). Before you apply a suggestion from a bot, check that it is right: do not add tests that cannot fail, API with no caller, or work on a request path to satisfy a comment.
4. After each fix, sweep what describes the changed behavior: docs, doc comments, AGENTS.md, test names. A test you add must fail with your fix reverted; check it.
   When a fix changes a term or a claim, search the PR's whole diff (git diff <base> HEAD) for other places that still state the old one and correct them in the same push; when a fix adds a sentence, search the same page for one that already says it and keep one, with a link from the other. (ai-dynamo/dynamo#20813, #20812)
5. Run the narrowest checks that prove each fix: the touched crate's or package's tests, the type checker, the linter. Use the repository's own skills and guidance for how to build and test. Do not run GPU or load tests.
6. Commit, but do not push and do not reply on any thread yet. A separate check reads your commits first; you push after it passes.

Wait for anything you start. If you run a build or a test in the background, wait for it in the foreground until it finishes; do not end your turn while it is still running. Your reply is read as the end of the job.

{{output}}

<!-- @revise -->
The check read your commits and rejected {{count}}:

{{rejections}}

For each rejected commit, do one of:
- change it so the problem is gone;
- drop it and change the item's verdict to SKIP or ASK with the reason;
- keep it when the rejection is wrong, and say why in your summary with the evidence: the command you ran and what it printed, or the file and line that shows it.

The check reads your summary and rechecks what you changed, so answer every rejection there by commit. The commits are not pushed, so you may amend, reorder, or drop them (git rebase, git commit --amend, git reset). Keep the commits that passed as they are. Do not push and do not reply on threads yet.

{{output}}

<!-- @publish -->
{{checkLine}}

1. Push once: {{push}}.
2. Reply on each thread you judged: "Fixed in <short sha>: <what changed>" for FIX, the reason for SKIP, and the question for ASK. For a FIX that is a decision: "Decided in <short sha>: <the choice>, because <why>. Reply here to change it." List those decisions under "Decisions" in your summary, so the author can find them in one place.
3. Resolve threads so the PR shows what is still open:
   - a bot's thread, and an AI review NIT: resolve it once you have replied, whether you fixed it or said why not;
   - any other AI review thread: resolve it only when you fixed it; a skipped one stays open for the next round to judge;
   - a human reviewer's thread: never; it is theirs to resolve.
4. Read the PR description against the pushed head (gh pr view --json body) and bring it up to date with gh pr edit:
   - correct every sentence that a commit you pushed, or a merge from the base branch, made false (a renamed test, a count, an "only X changes" claim, a list of conditions);
   - make the description changes that a comment you judged FIX asks for: a wrong call path, a stale count or test name, a missing section the repository's PR checklist requires, a related PR to link. A comment about the description is judged like any other; it is yours to fix, not the author's, and it needs no commit. Reply on its thread with what you changed.
   Keep the author's wording wherever it is still true, and add nothing nobody asked for. A section at the bottom between `review-desk:needs-you` comment markers is not part of the description: the factory writes it, so leave it exactly as it is. (ai-dynamo/dynamo#19038, #19039, #18804, #18443, #20812, #20813)
5. Do not request reviewers and do not mark the PR ready; the author does that.

{{output}}

<!-- @deslop -->
Job: deslop {{pr}} before the author reviews it. The PR's own changes are git diff {{baseSha}}..HEAD (head {{headSha}}).

Use the deslop skill on that diff: merge duplicate or redundant new types and structures, inline structures and helpers with one use, remove dead paths, defensive noise, and comments a person would not write, and keep behavior exactly. Do not remove a cache, a fast path, or a guard that keeps work off a request path: that changes cost, which is behavior. One cleanup per commit, the narrowest checks after each.

Commit, but do not push yet. A separate check reads your commits first; you push after it passes. If nothing is worth removing, change nothing and say so.

Wait for anything you start: do not end your turn while a build or a test is still running in the background.

Reply with one fenced block tagged ai-fix: { "summary": string, "items": [{ "url": "", "author": "deslop", "verdict": "FIX", "reason": string, "commit": string }], "pushed": false, "head": string }, one item per cleanup commit; head is git rev-parse HEAD.

<!-- @ci -->
Job: CI on {{pr}} fails at head {{headSha}} (merge base {{baseSha}}) because of the PR's own code. The CI babysitter's diagnosis: {{diagnosis}}

Failing checks:
{{failing}}

1. Read the failing jobs' logs (gh run view <run-id> --log-failed, or the job URL) and confirm the cause; the diagnosis may be wrong.
2. Reproduce it with the narrowest local command: the one test file, the type check, the linter. Do not run GPU or load tests; when only a GPU run reproduces it, fix from the log and say so.
3. Fix the cause with the smallest change: the PR's code, or the test when the test is what is wrong. One commit per cause. Leave failures the PR does not cause alone.
4. Re-run the narrow command until it passes. Commit, but do not push yet; a separate check reads your commits first.

Wait for anything you start: do not end your turn while a build or a test is still running in the background.

Report one item per failing check: FIX (with the commit), SKIP (not the PR's to fix; say why), or ASK.

{{output}}
