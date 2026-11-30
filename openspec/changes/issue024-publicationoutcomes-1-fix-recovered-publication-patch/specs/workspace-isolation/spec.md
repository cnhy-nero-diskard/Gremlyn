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

The system SHALL compare the pull request branch head observed during workspace
preparation against the authoritative remote branch immediately before publishing
results. If the remote head has moved, the job SHALL fail with a specific reason
unless the verified retained commit is already present at the remote branch head.

#### Scenario: Branch force-pushed during agent execution

- **WHEN** the pull request branch is updated remotely while the agent is running to a head other than an eligible retained commit
- **THEN** publication is refused with a reason identifying the changed head, and
  the agent's work is retained in the workspace for inspection

#### Scenario: Pull request metadata lags an eligible retained commit

- **WHEN** the pull request is open with the expected head branch, GitHub metadata reports the old SHA, and the authoritative remote ref is verified at the eligible retained commit
- **THEN** the attempt uses the verified branch state and records the commit as already present without attributing a push to the current attempt
