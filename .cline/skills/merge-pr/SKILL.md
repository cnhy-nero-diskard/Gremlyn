---
name: merge-pr
description: Merge a GitHub pull request into the repository's default branch, gated on its associated OpenSpec change being synced and archived (skippable when the unarchive was deliberate). Also handles semver bumps (major/minor/patch) from the default branch. Use when the user asks to merge a PR, wants to pick from open PRs, or requests a version bump/release.
allowed-tools: Bash(git:*), Bash(gh:*), Bash(openspec:*), Bash(powershell:*)
license: MIT
compatibility: Requires gh CLI (authenticated), openspec CLI, and Git.
metadata:
  author: cline
  version: "1.0"
---

# Merge PR

Merge a GitHub pull request into the repository's default branch after making sure
its associated OpenSpec change is synced and archived. Also handles semver bumps.

## Resolve the default branch

Query GitHub instead of assuming a branch name:

```bash
gh repo view --json defaultBranchRef --jq '.defaultBranchRef.name'
```

For a PR URL, pass its base repository as `OWNER/REPO` to `gh repo view`.
If the lookup fails or returns no branch, stop and report the issue; do not guess.

## Overview

Two independent operations:

- **Merge a PR** — resolve the PR, gate on OpenSpec sync + archive (skippable when the
  unarchive was deliberate), then merge into the default branch.
- **Bump a version** — check out the default branch, run the bump-tag script for a
  major/minor/patch bump.

## Mode A — Merge a PR

### 1. Resolve the PR

- If the user gave a PR number or URL, use it.
- Otherwise run:
  ```bash
  gh pr list --state open --json number,title,headRefName,baseRefName
  ```
  and present the open PRs (number, title, branch) for the user to choose.
  **Do not guess or auto-select a PR.**
- Read the selected PR's `baseRefName` with `gh pr view`. If it matches the
  repository's default branch, continue without asking, regardless of its name.
  If it differs, stop and report both names. Do not merge or retarget the PR.

### 2. Resolve the associated OpenSpec change

- Derive the change name from the PR's head branch: strip the leading `type/` prefix
  (e.g. `fix/auditfix-day-attribution` → `auditfix-day-attribution`).
- Confirm it exists: `openspec list --json` for active changes, or look under
  `openspec/changes/archive/` for an already-archived change.
- If no change can be matched, report it and ask whether to merge anyway or stop.

### 3. Sync + archive gate

**Deliberate-unarchive skip:** If the prompt explicitly says the unarchive was
deliberate (e.g. "the unarchive was deliberate", "skip sync/archive", "merge without
archiving"), skip this gate entirely and go straight to merge.

Otherwise:

1. Check out the PR's head branch so the sync/archive edits land on the branch being
   merged. If that branch is already checked out in a separate worktree, switch to
   that worktree directory instead. Before editing, fetch and fast-forward the branch
   so the sync/archive edits land on top of the latest remote state — do not proceed
   on a stale branch:
   ```bash
   git checkout <head-branch>
   git fetch origin
   git pull --ff-only
   # or, when using a worktree:
   cd <path-to-worktree>
   git fetch origin
   git pull --ff-only
   ```
   If `git pull --ff-only` fails (local and remote diverged), stop and report before
   continuing.
2. Run `openspec status --change "<name>" --json` to inspect delta specs.
3. If the change is still active and has delta specs → run `openspec-sync-specs`
   (agent-driven) to sync them into `openspec/specs/`, then commit and push; then run
   `openspec-archive-change` to archive the change, then commit and push again.
4. If the change is still active but has no delta specs → archive it directly, then
   commit and push.
5. If the change is already archived → nothing to do.

Commit and push after **each** sync and **each** archive occurrence — they are separate
operations and each must be recorded on the branch:
```bash
git add openspec/
git commit -m "chore: sync specs for <name>"
git push
# ...then, after archiving:
git commit -m "chore: archive <name> change"
git push
```

### 4. Merge (honor branch protections)

Refresh the PR's base, head SHA, merge state and checks immediately before merging.
Confirm that the base is still the default branch and the remote head matches the
commit reviewed after the sync/archive gate. Review `gh pr checks <PR>` and the
repository's auto-merge setting (`allow_auto_merge` from `gh api repos/OWNER/REPO`).

```bash
gh pr merge <PR> --auto --merge --match-head-commit <verified-head-sha>
```

- Use `--squash` or `--rebase` instead of `--merge` only if the user asks.
- If a required check failed, stop and report it. Otherwise, use the command above
  when auto-merge is enabled.
- If auto-merge is disabled, use the same command without `--auto` only when GitHub
  reports `mergeStateStatus: CLEAN` and all reported checks have passed or been
  skipped (or GitHub explicitly reports no checks). Stop on pending checks,
  uncertainty, or any merge blocker. Never bypass branch protections or change
  repository settings to merge.
- Verify the PR state and report whether it merged, is queued, or is blocked.

## Mode B — Bump a version

1. Resolve the default branch, ensure a clean working tree, then:
   ```bash
   git checkout <default-branch>
   git pull --ff-only origin <default-branch>
   ```
2. Run the bump script (Windows PowerShell or WSL/bash):
   ```powershell
   ./scripts/bump-tag.ps1 -Major   # or -Minor, -Patch
   ```
   ```bash
   ./scripts/bump-tag.sh --major   # or --minor, --patch
   ```
   Use `-DryRun` / `--dry-run` first to preview the next tag.
3. Report the new tag and that it was pushed to origin (this triggers the release
   workflow).

## Guardrails

- Never merge without resolving which PR (prompt when ambiguous).
- Never sync/archive or merge on a stale head branch; always fetch + `--ff-only` first, and stop if the branch diverged.
- Do not skip the sync + archive gate unless the prompt explicitly marks the unarchive
  as deliberate.
- Only merge PRs whose base matches the resolved default branch.
- Do not force-push, delete remote branches, or rewrite history.
- If the working tree is dirty, stop and ask before checking out the default branch.
- Report clearly what was synced, archived, merged, or tagged.
- Never use an immediate merge to sidestep CI, review, or merge-queue requirements.
