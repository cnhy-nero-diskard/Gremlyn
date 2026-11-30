# Proposal

## Why

A retry can push the previous attempt's validated commit during workspace preparation and later report failure because there are no fresh edits. The console then loses the publication evidence, and Git's exit status alone cannot explain the original rejection. [Issue #24](https://github.com/cnhy-nero-diskard/Gremlyn/issues/24)

## What Changes

- Discover a retained commit with matching prior-attempt evidence during preparation and defer its fast-forward push until the normal publishing stage.
- Record the source attempt, the commit, and the verified remote result so a clean retry can count as successful publication. Distinguish a commit already on the remote from one pushed by the current attempt.
- Preserve actionable Git exit and stderr details in redacted local diagnostics, including on recovery failure.
- Track GitHub reporting separately from the resolution result and expose both in the console.

## Capabilities

### New Capabilities

### Modified Capabilities

- `workspace-isolation` covers preparation of a workspace containing a known retained commit and verification of the target remote branch.
- `resolution-publication` covers publishing a retained commit, recording and reporting remote evidence, and retaining Git diagnostics.

## Impact

- Workspace preparation, the resolution orchestrator, publication Git helpers and policy, attempt persistence, GitHub replies, and console projections.
- First change in the `publicationOutcomes` series. Prerequisite changes are none. `issue022-publicationoutcomes-2-enhancement-no-changes-outcome-minor` follows it.
- The existing `resilient-push-on-head-changed` proposal covers recovery within an attempt. Coordinate its publication and remote-head deltas with this change when both are applied.
