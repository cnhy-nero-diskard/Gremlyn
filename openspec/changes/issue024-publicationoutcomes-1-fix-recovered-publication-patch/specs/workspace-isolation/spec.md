## MODIFIED Requirements

### Requirement: Workspace preparation sequence

Before the agent runs, the system SHALL bring the workspace to a known state by
fetching current remote state for the source repository, resolving the pull
request's head branch and head commit, and creating or updating the workspace so
that it has that branch checked out at that commit. An eligible retry SHALL be
allowed to prepare the branch at the exact latest local tip in that job's
durable retained-work lineage for validation and publication during the retry.

The system SHALL record the head commit identifier observed during preparation.
For retained work, the system SHALL distinguish the prepared local tip, its
lineage, and the observed remote head, and SHALL leave the remote branch
untouched during preparation. A changed remote at preparation SHALL be admitted
only when its exact SHA matches a recorded lineage baseline or its history is
verified to contain a recorded lineage SHA; otherwise preparation SHALL fail
closed and preserve the local work.

Publication evidence SHALL distinguish reachability of an earlier retained SHA,
reachability of the exact intended SHA, the exact authoritative remote tip, and
the SHA of the tree inspected and validated. Evidence for a retained ancestor
SHALL NOT substitute for evidence about the intended tip or validation of the
current tree.

Publication admission and preservation SHALL be separate decisions. Only a tip
whose provenance is established may be admitted for retry publication. However,
an unresolved transition intent, an unverified or unexplained local commit, or
any recorded unpublished tip SHALL remain protected even when it is ineligible
for publication. Workspace refresh, reuse, or reset SHALL NOT make such a tip
unreachable or overwrite it; the system SHALL retain a durable reference or
quarantine the workspace until the tip is proven safe or explicitly disposed of
through an audited operation. If provenance or reachability cannot be
established, the system SHALL fail closed and preserve the workspace.

#### Scenario: Fresh workspace

- **WHEN** no workspace exists for the pull request
- **THEN** one is created with the pull request's head branch checked out at its
  current head commit

#### Scenario: Existing clean workspace is refreshed

- **WHEN** a workspace exists, is clean, and is behind the remote head
- **THEN** it is updated to the current head commit before the agent runs

#### Scenario: An explicit retry finds the latest retained tip

- **WHEN** an isolated workspace is clean at the exact latest local tip recorded in the same job's retained-work lineage, and the remote is at a recorded baseline or its history contains a recorded lineage SHA
- **THEN** the retry prepares at that exact tip and carries the full lineage and current remote SHA into publication without pushing or treating historical ancestry as proof of current validation during preparation

#### Scenario: Clean workspace with unresolved local work is not refreshed

- **WHEN** a clean workspace contains an unverified, unexplained, or recorded unpublished tip and the remote has moved ahead
- **THEN** preparation preserves the tip in a durable reference or quarantined workspace and fails closed without refreshing, reusing, or overwriting the workspace

#### Scenario: Remote changed before retry preparation

- **WHEN** the remote SHA differs from the most recent recorded baseline before retry preparation
- **THEN** preparation admits it only if it matches another recorded baseline or verified history contains a recorded lineage SHA; otherwise it fails closed without resetting, pushing, or discarding any retained tip

#### Scenario: An ahead commit has no matching prior-attempt evidence

- **WHEN** a workspace is ahead of the remote and its local HEAD cannot be matched to eligible retained work for this job
- **THEN** preparation fails with a specific reason and neither pushes nor discards the commit

### Requirement: Head commit is re-verified before publication

The system SHALL compare the exact prepared local HEAD and the pull request head
observed during workspace preparation against the current local and authoritative
remote state at each commit, push, and no-push completion boundary. Before an
orchestrator-owned commit, local HEAD SHALL remain at the prepared SHA and the
inspected index/worktree snapshot SHALL be unchanged. After commit creation, the
system SHALL verify that HEAD is the exact durably recorded orchestrator-owned
intended SHA and SHALL push that SHA, not an unverified current HEAD. Every
recovery transition SHALL record its source and resulting tip and SHALL be
followed by fresh inspection and validation before another publication decision.
Any unexplained HEAD or snapshot movement fails closed.

A clean ordinary no-op may make a recorded fast-forward to the exact current
authoritative remote tip without entering push recovery; it SHALL then repeat
inspection and validation on that tip and verify the remote still names that
SHA before reporting `no-changes`. This refresh is not permitted when local
edits or unexplained commits exist.

For an attempt with publishable work, if the remote head has moved while the pull
request remains open on the expected branch, the job SHALL enter the bounded
resilient-push loop (fetch, merge the remote head, re-inspect, revalidate, and
retry) rather than fail immediately. A retained retry SHALL first prove that
local HEAD is the exact latest eligible tip in its durable lineage; recovery
SHALL preserve the lineage in the resulting history. Remote ancestry of an old
retained SHA is evidence only that this SHA is present: it SHALL NOT prove that
the current intended tip or validated tree is present or effective. A no-push
completion is allowed only when there are no remaining edits or commits to
publish, the workspace is reconciled to the authoritative tip, and that exact
current tree has passed fresh inspection and validation. If the loop exhausts
its bound or a precondition fails, the attempt SHALL fail and retain every
eligible unpublished lineage tip for inspection. The system SHALL NOT
force-push, rebase, or rewrite existing history.

#### Scenario: Branch force-pushed during agent execution

- **WHEN** the attempt has publishable work and the pull request branch is updated remotely while the agent is running to a head other than an eligible retained tip
- **THEN** the resilient-push loop attempts bounded reconciliation, and publication is refused with a reason identifying the changed head only if recovery exhausts its bound; the agent's work is retained for inspection

#### Scenario: Remote contains a retained ancestor but not the current tip

- **WHEN** the pull request is open with the expected head branch and the authoritative remote history contains the original retained SHA but is at a later tip
- **THEN** the system records the retained SHA's reachability separately from the exact intended SHA, authoritative remote tip, and validated-tree SHA; it reconciles to the authoritative tip and freshly inspects and validates that tree before any current success or no-push completion

#### Scenario: Remote descendant changes or reverts the retained fix

- **WHEN** the authoritative remote is a descendant of the retained SHA but its current tree changes or reverts the retained fix
- **THEN** historical ancestry does not count as proof that the fix remains effective; inspection and configured validation run against the reconciled current tree, and current success is withheld if those checks fail

#### Scenario: Fresh edits remain when the retained SHA is already present

- **WHEN** a retry has fresh validated edits based on a retained SHA that is already reachable from the remote
- **THEN** the attempt reconciles the authoritative remote within the bounded recovery rules and publishes a freshly validated tip containing both the retained lineage and fresh edits; it does not take an already-present or no-push shortcut based only on the retained SHA

#### Scenario: Retained retry encounters a moved remote

- **WHEN** the remote moves after preparation for a retry whose exact prepared local HEAD is the latest eligible tip in its retained lineage
- **THEN** the bounded resilient-push loop fetches and merges the remote head, durably records the transition lineage, re-inspects and revalidates the resulting tree, and retries without force-pushing; every source retained SHA remains in the resulting history, or the attempt fails with all retained tips preserved

#### Scenario: Clean ordinary no-op observes a moved remote

- **WHEN** an ordinary attempt has no edits to publish and the remote moved after preparation
- **THEN** it never enters a push-recovery loop; it may fast-forward to the authoritative tip and freshly inspect and validate it, reporting `no-changes` only if the remote still names that SHA, otherwise it records a non-publishing safety disposition

#### Scenario: Local HEAD changes without a supported transition

- **WHEN** an agent, reset, validation command, or retry changes local HEAD away from the exact prepared SHA before the orchestrator commit, or away from the recorded intended SHA afterwards, without a recorded recovery or clean no-op refresh transition
- **THEN** publication and no-changes classification are refused even if the index/worktree is clean or has returned to the same file contents

### Requirement: Unused workspaces are reclaimed

The system SHALL reclaim the disk occupied by a pull request workspace that is no
longer in use. A workspace SHALL be eligible for automatic reclamation only when
all of the following hold:

- it is a workspace path the system derives for a pull request beneath a
  configured workspace root;
- no job for that repository and pull request is in a non-terminal status;
- it contains no uncommitted or untracked changes;
- it has been inactive for at least a configured minimum age; and
- no unresolved transition intent, unverified or unexplained local commit, or
  recorded unpublished tip for that repository and pull request remains; and
- provenance and reachability of local commits and recorded tips are established
  well enough to determine that no protected work would be lost.

Every recorded unpublished tip, unresolved transition intent, and unverified or
unexplained local commit SHALL be protected from automatic reclamation,
regardless of whether it is eligible for retry publication or reachable from
the checked-out branch. Protection includes an independent fallback clone and
requires durable references or an equivalent quarantined copy so garbage
collection or later workspace reuse cannot discard the only copy. Terminal
status, including `no-changes`, and workspace age SHALL NOT override this
protection. If provenance, reachability, or publication status cannot be
established, the system SHALL refuse reclamation and retain the workspace. An
operator may remove protected work only through an explicitly audited disposal
operation. After every protected tip is verified published or explicitly
disposed of, the ordinary reclamation criteria apply.

Reclamation SHALL succeed whether the workspace is a linked worktree or an
independent clone created by the fallback path, and SHALL leave the source
repository's worktree registry consistent afterwards.

Each reclamation and each refusal SHALL be recorded with its target and reason.

#### Scenario: Workspace for a finished pull request is reclaimed

- **WHEN** a workspace's pull request has no non-terminal job, the workspace is clean, and it has been inactive beyond the configured minimum age with no unresolved intent, unverified or unexplained local commit, or unpublished tip
- **THEN** the workspace is removed, the source repository's worktree registry is left consistent, and the reclamation is recorded

#### Scenario: Standalone fallback clone is reclaimed

- **WHEN** an eligible workspace is an independent clone rather than a linked worktree and has no unresolved intent, unverified or unexplained local commit, or recorded unpublished tip
- **THEN** it is reclaimed and the reclamation is recorded

#### Scenario: Active work is never reclaimed

- **WHEN** a job for a workspace's repository and pull request is queued, running, or otherwise non-terminal
- **THEN** that workspace is not reclaimed

#### Scenario: Recent workspace is retained

- **WHEN** an otherwise eligible workspace has been inactive for less than the configured minimum age
- **THEN** it is retained

#### Scenario: Old clean workspace with unverified or unexplained work is retained

- **WHEN** a terminal job has an unresolved transition intent, an unverified or unexplained local commit, or any recorded unpublished tip and its clean workspace is older than the configured minimum age
- **THEN** reclamation retains the workspace and all protected tips, even if they are not eligible for retry publication or are not reachable from the checked-out branch, and records the protection reason

#### Scenario: Ambiguous clean restart in a standalone clone is retained

- **WHEN** a process restarts in an independent clone after a transition intent but cannot uniquely match the clean local tip M to that intent, and the workspace later exceeds the reclamation age
- **THEN** M remains ineligible for publication, but a durable reference or quarantined workspace preserves it and reclamation refuses to remove the clone until the intent is resolved or audited disposal is recorded

#### Scenario: Intended tip is no longer reachable from the checked-out branch

- **WHEN** unexplained HEAD drift leaves a recorded intended tip unreachable from the checked-out branch
- **THEN** the tip remains protected by a durable reference or quarantined copy, and neither workspace refresh/reuse nor age-based reclamation may discard it until it is verified published or explicitly disposed of

#### Scenario: Verified latest retained tip allows ordinary reclamation

- **WHEN** publication of the latest intended tip in the retained lineage is verified, no other protected tip or unresolved intent remains, and the workspace has no active job, is clean, and is older than the configured minimum age
- **THEN** the workspace is eligible for ordinary reclamation and the outcome is recorded
