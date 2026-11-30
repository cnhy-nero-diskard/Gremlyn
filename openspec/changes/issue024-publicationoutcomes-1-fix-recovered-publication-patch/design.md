# Design

## Context

`prepareWorkspace` currently fast-forward pushes a clean local HEAD ahead of the expected SHA. Its return value carries only the prepared HEAD. Later, `publishIfEligible` handles dirty-tree commits, and `runAttempt` records only the push performed through that path. The queue already serializes attempts for the same repository and PR.

## Goals / Non-Goals

- Use the existing publication and cancellation boundary for retained work.
- Retain attributable publication and diagnostic facts independently of GitHub reply delivery.
- Apply and archive `resilient-push-on-head-changed` first. Retained retries use its bounded fetch/merge/revalidate loop when the remote moves; the original retained SHA remains attributable through that transition.

## Decisions

### Discover retained work during preparation

In `ResolutionOrchestrator`, use an explicit retry of the same job and prior attempt evidence to qualify a candidate. Match the isolated workspace, branch and exact local commit against the recorded attempt and its base. Use the prior publication-stage evidence to establish provenance, then run the current inspection and configured validations. Existing quarantine, branch, ownership and workspace checks still govern admission. A local descendant of the base alone cannot establish provenance.

Carry the candidate, source attempt, local prepared SHA and independently fetched remote baseline through the preparation result. Keep the ordinary workspace refresh path for attempts without a candidate. Preserve unexplained ahead commits for inspection. Recording a preparation-time push would fix the missing accounting, but staging the commit locally until publishing also gives the retry the existing validation and cancellation boundaries.

Before classifying a no-op or publishing, verify that local HEAD is still the exact prepared SHA and that the index/worktree snapshot has not drifted since independent inspection. A changed HEAD or snapshot fails closed unless it is a recorded transition produced by the resilient-push loop and followed by fresh inspection and validation. This rejects agent-created or reset commits, validation-side movement, and replacement of a retained candidate even when the tree is clean.

### Verify and record publication at the publishing boundary

Check the GitHub PR's open state and expected branch identity. Read the exact remote branch ref through Git for commit checks. If the remote is at the expected base, the retry can fast-forward the exact retained SHA when the tree is clean. If the remote already contains the retained SHA, record it as present and avoid a redundant push. A moved remote enters the bounded resilient-push loop (fetch, merge, inspect, revalidate, retry); the retained SHA must remain in the resulting history, transitions are recorded, and no force-push or history rewrite is allowed. New validated edits can use the ordinary commit path on top of the retained commit.

Automatic reclamation is not publication evidence. Any workspace containing a job's eligible retained commit whose publication is unverified remains protected regardless of terminal status, age, or whether it is a linked worktree or fallback clone. Keep the local copy until verified publication or an explicit, audited operator disposal.

Record the intended SHA and provenance before the push, then persist the result at the push boundary. For a recovery push, re-read the remote ref to verify the result. Preserve whether the remote already held the commit, Git acknowledged a push, or remote confirmation was unavailable. An interrupted attempt can still retain those facts. On a later explicit retry, verified remote presence can reconcile a lost acknowledgement without falsely attributing a new push.

Extend attempt storage and projections without overloading `pushed` as an assertion that this attempt sent a commit when it merely observed remote presence. GitHub reply delivery uses its own status. Record the publication outcome even if posting fails, and avoid a success reply until the publication evidence is established.

### Carry Git failure details to the local console

Preserve the subprocess exit code and bounded stderr through both the normal push path and recovery handling. Redact using configured secrets and credential-shaped patterns before persisting or logging. Put the sanitized detail on the attempt using the existing failure-detail projection. Use the established failure reason in GitHub replies and omit subprocess payloads there. Exit status alone cannot classify a rejection as a moved head.

## Risks / Trade-offs

- GitHub PR metadata can lag the remote branch. Verify the SHA through Git and use GitHub for PR state and branch identity.
- A retained retry can encounter a remote move after preparation. Applying the resilient-push change first gives both plans one bounded recovery contract; exhaustion fails without deleting the retained candidate or force-pushing.
- Git and SQLite cannot update atomically. A recorded push intent and authoritative ref verification let a later retry reconcile the result. A branch that has moved again is treated according to the recorded evidence and current safety checks.
- A retry now waits for its checks before publishing the retained commit. It keeps the existing commit available for inspection if a check fails or the operator cancels.

## Migration Plan

Add nullable recovery evidence for new attempts and preserve historical attempt records. Use the existing committed SHA and push fields when displaying older history. Avoid inferring recovered publication from an old `no-changes` reason.
