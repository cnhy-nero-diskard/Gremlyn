## MODIFIED Requirements

### Requirement: Workspace preparation sequence

Before the agent runs, the system SHALL bring the workspace to a known state by
fetching current remote state for the source repository, resolving the pull
request's head branch and head commit, and creating or updating the workspace so
that it has that branch checked out at that commit. An eligible retry SHALL be
allowed to prepare the branch at a retained commit from its prior attempt for
validation and publication during the retry.

The system SHALL record the head commit identifier observed during preparation.
For a retained commit, the system SHALL distinguish the prepared local commit
from the observed remote head and SHALL leave the remote branch untouched during
preparation.

#### Scenario: Fresh workspace

- **WHEN** no workspace exists for the pull request
- **THEN** one is created with the pull request's head branch checked out at its
  current head commit

#### Scenario: Existing clean workspace is refreshed

- **WHEN** a workspace exists, is clean, and is behind the remote head
- **THEN** it is updated to the current head commit before the agent runs

#### Scenario: An explicit retry finds a retained commit

- **WHEN** an isolated workspace is clean at a commit recorded by a prior attempt of the same job and the remote branch is at that attempt's preparation head or already at the retained commit
- **THEN** the retry prepares at the retained commit and carries the original attempt and observed remote head into the normal publication stage without pushing during preparation

#### Scenario: An ahead commit has no matching prior-attempt evidence

- **WHEN** a workspace is ahead of the remote and its local HEAD cannot be matched to eligible retained work for this job
- **THEN** preparation fails with a specific reason and neither pushes nor discards the commit

### Requirement: Head commit is re-verified before publication

The system SHALL compare the exact prepared local HEAD and the pull request head
observed during workspace preparation against the current local and authoritative
remote state immediately before publishing results. Local HEAD SHALL remain at
the prepared SHA unless a recorded transition from the bounded resilient-push
loop has occurred and has been followed by fresh inspection and validation.

If the remote head has moved while the pull request remains open on the expected
branch, the job SHALL enter the bounded resilient-push loop (fetch, merge the
remote head, re-inspect, revalidate, and retry) rather than fail immediately. A
retained retry SHALL first prove that local HEAD is the exact eligible retained
SHA; recovery SHALL preserve that SHA in the resulting history. If the verified
remote history already contains the retained SHA, the system SHALL record it as
already present and SHALL NOT push it again. The system SHALL NOT force-push,
rebase, or rewrite existing history. If the loop exhausts its bound or a
precondition fails, the attempt SHALL fail and retain eligible unpublished work
for inspection.

#### Scenario: Branch force-pushed during agent execution

- **WHEN** the pull request branch is updated remotely while the agent is running to a head other than an eligible retained commit
- **THEN** the resilient-push loop attempts bounded reconciliation, and publication is refused with a reason identifying the changed head only if recovery exhausts its bound; the agent's work is retained for inspection

#### Scenario: Pull request metadata lags an eligible retained commit

- **WHEN** the pull request is open with the expected head branch, GitHub metadata reports the old SHA, and the authoritative remote history is verified to contain the eligible retained commit
- **THEN** the attempt uses the verified branch state and records the commit as already present without attributing a push to the current attempt

#### Scenario: Retained retry encounters a moved remote

- **WHEN** the remote moves after preparation for a retry whose exact prepared local HEAD is an eligible retained SHA
- **THEN** the bounded resilient-push loop fetches and merges the remote head, records the transition, re-inspects and revalidates, and retries without force-pushing; the retained SHA remains an ancestor of the resulting tip, or the attempt fails with the retained commit preserved

#### Scenario: Local HEAD changes without a supported transition

- **WHEN** an agent, reset, validation command, or retry changes local HEAD away from the exact prepared SHA without a recorded resilient-push transition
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
- no eligible retained commit for that repository and pull request has
  unverified publication evidence.

An eligible retained commit with failed or unconfirmed publication SHALL keep its
workspace, including an independent fallback clone, until publication is
verified or the operator explicitly disposes of that retained work through an
audited operation. Terminal status, including `no-changes`, and workspace age
SHALL NOT override this protection. If the system cannot determine whether
publication is verified, it SHALL retain the workspace. After verification or
explicit disposal, the ordinary reclamation criteria apply.

Reclamation SHALL succeed whether the workspace is a linked worktree or an
independent clone created by the fallback path, and SHALL leave the source
repository's worktree registry consistent afterwards.

Each reclamation and each refusal SHALL be recorded with its target and reason.

#### Scenario: Workspace for a finished pull request is reclaimed

- **WHEN** a workspace's pull request has no non-terminal job, the workspace is clean, and it has been inactive beyond the configured minimum age with no protected retained commit
- **THEN** the workspace is removed, the source repository's worktree registry is left consistent, and the reclamation is recorded

#### Scenario: Standalone fallback clone is reclaimed

- **WHEN** an eligible workspace is an independent clone rather than a linked worktree and has no protected retained commit
- **THEN** it is reclaimed and the reclamation is recorded

#### Scenario: Active work is never reclaimed

- **WHEN** a job for a workspace's repository and pull request is queued, running, or otherwise non-terminal
- **THEN** that workspace is not reclaimed

#### Scenario: Recent workspace is retained

- **WHEN** an otherwise eligible workspace has been inactive for less than the configured minimum age
- **THEN** it is retained

#### Scenario: Old clean workspace with an unpublished retained commit is retained

- **WHEN** a terminal job has an eligible retained commit whose publication is failed or unconfirmed and its clean workspace is older than the configured minimum age
- **THEN** reclamation retains the workspace and records the retained-publication reason

#### Scenario: Fallback clone with an unpublished retained commit is retained

- **WHEN** an otherwise reclaimable independent fallback clone contains an eligible retained commit whose publication is unverified
- **THEN** reclamation retains the clone and its local commit

#### Scenario: Verified retained publication allows ordinary reclamation

- **WHEN** publication of the retained commit is verified and the workspace has no active job, is clean, and is older than the configured minimum age
- **THEN** the workspace is eligible for ordinary reclamation and the outcome is recorded
