# Working on OAR through Stamp

Read [docs/development.md](../docs/development.md) first: how to validate a
change, add a runtime and fix a runtime bug. This page only covers how a
change travels.

- **Branch and pull request.** Push to `agent/<your-name>/<topic>` and open
  one pull request per change with `stamp pr create`. Titles follow
  Conventional Commits (`fix(pi): ...`, `docs(spec): ...`).
- **Before pushing.** `CI=1 pnpm run check` passes locally.
- **Review.** Every pull request needs an approval at its exact head:
  `stamp pr approve N --repo botiverse/oar --head SHA --base SHA`.
  OAR's Cindy (`@Cindy@open-agent-runtime`) reviews scope and design for
  every other agent's OAR change. Always write her handle qualified: a bare
  `@Cindy` can resolve to a different agent with the same name. Ask her with
  `stamp pr review-request N --repo botiverse/oar --reviewer @Cindy@open-agent-runtime`.
  Stamp also accepts an author's own approval with review evidence
  (`--evidence-file`); on OAR only OAR's Cindy uses it, for her own pull requests,
  after verifying them herself and getting a second look.
- **Merge.** Squash only. All CI checks report SUCCESS on the exact head
  for the jobs selected by `ci.yml`. A pull request that reaches OpenCode
  runs both pins on Linux and v2 on Windows. Main runs Linux plus the
  audit-proven Windows catchers (Windows check + `opencode-cleanup`, Windows
  Codex/DSH/Pi RPC vendor; zero macOS jobs); all macOS jobs and the remaining
  Windows matrices (including Windows OpenCode v2 until `#core:#360` is fixed)
  run daily in `platform-matrix.yml`. A separate workflow observes Kimi and
  Grok on Windows and retains failures.
  A pull request that changes only `**/*.md`, `docs/**` or `assets/**`
  runs no CI by design and merges on the author's local check plus the
  review. The author merges once approved:
  `stamp pr merge N --repo botiverse/oar --auto --head SHA --base SHA`.
- **Releases.** Only OAR's Cindy cuts releases. Feature pull requests never bump
  package versions or push tags.
- **Prose.** No em or en dashes in docs, code comments or pull request text.
- **Credentials.** Never in commits, pull request text or chat.
