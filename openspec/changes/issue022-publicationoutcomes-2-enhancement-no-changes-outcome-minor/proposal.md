# Proposal

## Why

A successful investigation can leave a clean worktree after the agent completes and validation passes. Gremlyn currently records that result as a publishing failure, giving operators and reviewers the wrong signal. [Issue #22](https://github.com/cnhy-nero-diskard/Gremlyn/issues/22)

## What Changes

- Add a durable **No changes** terminal outcome for a clean, validated run with no publication.
- Show the neutral outcome in the web console, terminal, and GitHub reply. Include a short agent summary when safely available.
- Keep execution, validation, and safety failures distinguishable for clean worktrees. Keep verified recovery publication classified as success.
- Finish a **No changes** attempt without committing or pushing. Record GitHub reply delivery independently.

## Capabilities

### New Capabilities

### Modified Capabilities

- `job-orchestration` adds a terminal status with durable attempt and timeline records.
- `resolution-publication` defines eligibility and completion reporting for a clean run.
- `workspace-isolation` keeps no-changes terminal rows reclaimable only when no eligible unpublished or unconfirmed retained commit is protected by the prerequisite change.
- `operator-console` adds the neutral outcome to recent completions and job detail.
- `terminal-operator-experience` displays and counts neutral completions and makes them silent.

## Impact

- Publication policy, resolution orchestrator, status and attempt storage, web and terminal status projections, GitHub reactions and review replies.
- Second change in the `publicationOutcomes` series. Prerequisite change is `issue024-publicationoutcomes-1-fix-recovered-publication-patch`.
- Coordinate the neutral completion and skipped publication state with the pending `surface-job-safety-progress` console change.
