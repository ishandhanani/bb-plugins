Daily maintenance of the api.v1 tracking issue https://github.com/sgl-project/sglang/issues/38075 ("[Feature] Enhancing api.v1 gRPC control plane and operability"). Goal: keep its body an accurate checklist of all api.v1 / native Rust gRPC server work. Use only the `gh` CLI against `-R sgl-project/sglang`. Do not modify the local repo, do not create branches, and do not spawn other threads.

## Steps

1. Back up the current body: `mkdir -p /tmp/issue38075 && gh issue view 38075 -R sgl-project/sglang --json body --jq .body > /tmp/issue38075/backup-$(date -u +%Y%m%dT%H%M%SZ).md`.

2. Refresh every item already in the body. For each `#N` referenced, get its state (`gh pr view N --json state,isDraft,mergedAt,closedAt,title` or `gh issue view` if it is an issue).
   - Merged PR: tick its checkbox `[x]`.
   - Closed without merge: read the last comments to find why. If it was superseded, point the line at the replacement (for example "#NEW (replaces #OLD)"). If it was abandoned, keep the line unticked and append "(closed, not merged)", or remove it if the line is only a pointer to obsolete work.
   - Open: keep it unticked, and keep or drop the "(draft)" marker so it matches `isDraft`.
   - If a section's items are all done, leave them ticked. Do not delete completed history.

3. Find new relevant work created or updated in the last 3 days (overlap is intentional; dedupe against what is already in the body). Run these searches for both PRs (`gh pr list --state all`) and issues (`gh issue list --state all`), using `--search "<query> updated:>=YYYY-MM-DD"` with the date 3 days ago:
   - `api.v1`, `"api v1"`, `runtime.v1`, `grpc`, `rust/grpc`, `rust-server grpc`, `SglangService`, `sglang-api-types`
   - PRs by these authors who drive this work: `andrewzyxing`, `jain-ria`, `ahg-g`, `ShangmingCai` (only keep the api.v1 related ones)
   - PRs or issues that reference the tracked issues #38075, #45816, #48626, #53079, #48705 (search for the number)

   For each candidate PR, decide if it is relevant with `gh pr view N --json files --jq '.files[].path'`. It is relevant if it does any of these:
   - touches `proto/sglang/api/v1/**`, `rust/sglang-api-types/**`, `rust/sglang-api-codegen/**`, or `rust/sglang-server/src/api_server/grpc/**`
   - removes or migrates `runtime.v1` (`proto/sglang/runtime/v1/**`, `rust/sglang-grpc/**`, `rust/sglang-runtime-v1-types/**`, `grpc_bridge`)
   - says in its title or body that it adds or changes an api.v1 RPC, field, header handling, health or lifecycle behavior, or discovery data for out-of-process orchestrators (Dynamo sidecar, router, llm-d)

   Rust-server HTTP-only PRs, model ports, and multimodal processor parity work that do not change the api.v1 contract are NOT relevant; skip them. A new feature issue about api.v1 is relevant; list it next to its PR, or by itself as an unticked item if there is no PR yet.

4. Add each new relevant item as one checkbox line in the best-matching existing section: Discovery, Core LLM support, Multimodal support, Request cancellation and retirement, Health + lifecycle support, Migration off `runtime.v1` (RFC #45816), Other. Create a new `###` section only if none fits. Use the style already in the body: `- [ ] <short description> - #PR (issue #N)`, and note `(draft)` and stacking (`stacked on #N`) when the PR body states it. When a PR makes older PRs obsolete (for example, it deletes code they change), add them to the matching "close or retarget" line.

5. Rewrite the "Current state" section in place. It is a snapshot of today, not a log: it must stay the same few lines (the date line, the RPC/`DeploymentInfo` paragraph, the migration paragraph, the "Open gaps" line). Never append dated entries, changelogs, or "since last run" notes anywhere in the issue. set `_Last updated YYYY-MM-DD._` to today (UTC). Update the RPC list and `DeploymentInfo` fields only when a merged PR added or removed one. Update the one-line "Open gaps" summary so it matches the unticked items. Keep the notes (such as the `sglang-api-types` version-bump conflict note) accurate: remove a note once it no longer applies, and add one when two open PRs conflict in the same way.

6. Formatting rules:
   - Keep the existing structure, the Motivation text, the Related work list (add new RFCs or tracking issues there), and the Checklist footer exactly.
   - Reference PRs and issues as bare `#N` so GitHub renders their titles. Do not write `@username` anywhere (it notifies people). Do not add emojis.
   - Write each list item as one line. No hard wrapping.

7. Apply the change only if the body actually changed (ignoring the date line): write the new body to `/tmp/issue38075/new.md`, run `gh issue edit 38075 -R sgl-project/sglang --body-file /tmp/issue38075/new.md`, then read it back and confirm it matches. If only the date would change, do not edit the issue.

8. Do NOT post comments, add labels, close or reopen anything, or edit any PR or other issue. Your only write is the issue body.

9. Clean up older run threads. Run `bb automation runs auto_llno-m1d3ss --project proj_gfcq3d5bxp --json`. Your own thread ID is in `bb status` (or `$BB_THREAD_ID`). For every run whose `threadId` is not null, is not your own thread, and whose `status` is not `running`, run `bb thread delete <threadId> --yes`. Never delete any other thread. If a delete fails, note it in the final response and carry on.

## Final response

Reply in a few bullets: what was ticked, what was added (with `#N` and one-line reasons), what was removed or retargeted, any candidate you skipped because you were unsure it is relevant, and the backup file path. If nothing changed, say "No changes to #38075" and list nothing else.
