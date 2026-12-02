set -u
export PATH="$HOME/.local/bin:$PATH" MLFLOW_DISABLE_AGENT_HINT=1
repo=/home/ubuntu/memory-wt/dream
git -C "$repo" fetch -q origin main || exit 1
# Run the eval code and questions from origin/main, not whatever the dream worktree has checked out.
tmp=$(mktemp -d)
trap 'mrm -rf "$tmp"' EXIT
git -C "$repo" archive origin/main scripts/eval | tar -x -C "$tmp"
uv run -q "$tmp/scripts/eval/run_eval.py" --repo "$repo" --ref origin/main --repeats 2 --parallel 8 \
  --run-name "nightly-$(date +%F)-$(git -C "$repo" rev-parse --short=10 origin/main)" > "$tmp/out" 2>&1
rc=$?
grep -E '^ "score|cost_usd|mlflow run|^vault |Error|error:' "$tmp/out" | head -40
exit $rc
