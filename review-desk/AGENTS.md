# Review Desk Agent Instructions

Before modifying `review-desk/`:

- Read [`factory/README.md`](factory/README.md) for the Review Graph architecture and workflow diagrams.
- Follow [`skills/review-desk-dev/SKILL.md`](skills/review-desk-dev/SKILL.md) for architecture boundaries, SQLite append-only migration rules, Node 24 `.ts` import rules, and safe worktree practices.
- Keep all factory transition logic pure inside `factory/engine.ts` and `factory/workflows.ts` — never add factory state-machine branching back into `server.ts`.
- Verify every change with:
  ```sh
  npm test && npm run typecheck && bb plugin build .
  ```
