# resolution-publication Specification

## Purpose
Independently judges whether an agent's work is fit to publish, commits and pushes
it when it is, and reports a concise outcome back to the pull request either way.

## Requirements

### Requirement: Agent success is not command success

The system SHALL evaluate the outcome of an attempt independently of the agent's
own report. A successful agent exit SHALL NOT by itself authorize publication.

#### Scenario: Agent reports success but changed nothing

- **WHEN** the agent exits successfully but the workspace has no modifications
- **THEN** nothing is committed or pushed, and the outcome records that no changes
  were made

#### Scenario: Agent reports success but validation fails

- **WHEN** the agent exits successfully and configured validation fails
- **THEN** nothing is pushed and the attempt is recorded as failed at validation
- **AND** when the PR head is still the prepared head, the workspace branch is reset
  to that head with the exact candidate edits uncommitted, and the candidate commit is
  retained only under the attempt's private evidence ref

### Requirement: Independent workspace inspection

After the agent exits, the system SHALL inspect the workspace to determine whether
files were modified, whether the repository is in a valid state, whether the
expected branch is still checked out, and whether conflict markers or a conflicted
merge state are present.

#### Scenario: Branch changed during the run

- **WHEN** inspection finds a branch other than the pull request head branch
  checked out
- **THEN** the attempt fails with a specific reason and nothing is published

#### Scenario: Conflicted state after the run

- **WHEN** inspection finds the workspace in a conflicted state
- **THEN** the attempt fails with a specific reason and nothing is published

### Requirement: Repository-defined validation

The system SHALL run the validation commands configured for the repository in the
prepared workspace, recording each command's exit status, output, and duration. It
SHALL NOT substitute built-in or inferred commands when none are configured.
Candidate-integrity verification failures SHALL also be recorded distinctly from the
command's exit status, with an actionable diagnostic in the validation output.

#### Scenario: Validation results recorded per command

- **WHEN** a repository configures multiple validation commands and one fails
- **THEN** each command's individual outcome is recorded, and the failing command
  is identifiable

#### Scenario: Validation changes the isolated candidate

- **WHEN** a validation command exits successfully but changes tracked candidate files,
  or candidate integrity cannot be verified
- **THEN** the validation run records a labelled synthetic failure, preserves the
  command's actual exit code and output, names the affected command, and blocks
  publication

### Requirement: Publication preconditions

The system SHALL publish results only when all of the following hold. A local candidate commit MAY be
created before validation is complete. If a later precondition fails, no candidate SHALL be pushed,
and a retry SHALL validate a candidate again rather than automatically publishing the retained commit.

- The agent exited successfully.
- The workspace contains modifications.
- Workspace inspection found no inconsistent state.
- All configured validation commands succeeded.
- The pull request head commit is unchanged from workspace preparation, or the resilient-push loop safely reconciles it within its retry bound.
- The pull request is still open.

#### Scenario: Any precondition failure blocks publication

- **WHEN** any publication precondition is not satisfied
- **THEN** no commit is pushed, the recorded outcome names the failed precondition, and any local candidate remains private and is not automatically published by a retry

#### Scenario: Moved head enters recovery instead of blocking

- **WHEN** the pull request head commit differs from workspace preparation but the pull request is still open
- **THEN** the system enters the resilient-push loop (fetch, merge remote in, re-validate, retry push) instead of blocking immediately; `head-changed` is recorded if recovery exhausts its retry bound or stops early because the fetched history cannot be safely reconciled

#### Scenario: Rewritten head is not merged into the resolution

- **WHEN** the fetched pull request head is not a descendant of the last reconciled remote head
- **THEN** recovery stops with `head-changed`, preserves the local resolution, and does not merge or publish the rewritten history

### Requirement: Commit and push policy

When publication succeeds, the candidate commit in the workspace SHALL have a deterministic, attributable message that references the originating review comment, and SHALL be pushed to the existing pull request head branch only after validation and all other publication preconditions pass. The resulting commit identifier SHALL be recorded. A candidate commit created for validation SHALL remain local and private until then.

The system SHALL NOT force-push, SHALL NOT rewrite already-pushed history, SHALL NOT create or delete branches, and SHALL NOT merge the pull request. Integrating the moved remote head by merging it into the workspace (a local merge commit that is then pushed normally) is permitted and SHALL NOT count as merging the pull request.

Commit author name and email SHALL come from explicit configuration independently of both the dedicated GitHub API identity and the Git transport credentials used to push. This SHALL permit published commits to be attributed to a configured human whose email is verified by GitHub.

#### Scenario: Successful publication

- **WHEN** all publication preconditions hold
- **THEN** a commit is created and pushed to the pull request head branch and its identifier is recorded on the attempt

#### Scenario: Human attribution with bot publication

- **WHEN** the orchestrator uses a dedicated bot for GitHub API operations and the commit author is configured as a human developer
- **THEN** the commit records the configured human name and email while the bot remains the identity that polls and reports through the GitHub API

#### Scenario: Push rejected

- **WHEN** the push is rejected by the remote as non-fast-forward
- **THEN** the system enters the resilient-push loop instead of failing immediately, and fails with a reason identifying the rejection only if recovery exhausts its retry bound; no history is rewritten and no force-push is attempted at any point

#### Scenario: Concurrently deleted branch is not recreated

- **WHEN** the pull request head branch is deleted after the final head check but before push negotiation
- **THEN** the push is rejected using the expected prior head, the branch remains absent, and publication is not recorded as successful

#### Scenario: Pull request is never merged

- **WHEN** an attempt succeeds
- **THEN** the pull request remains unmerged

### Requirement: Cancellation checkpoint before publication

Publication SHALL observe cancellation independently of its preconditions. The
system SHALL check for cancellation before creating a commit and again immediately
before pushing, and SHALL abandon publication at either point if the attempt has
been cancelled.

A cancelled attempt SHALL NOT be recorded or reported as a publication precondition
failure. Cancellation is an operator decision, not a judgement about the work, and
the two SHALL remain distinguishable in the attempt record and in anything reported
to the pull request.

#### Scenario: Cancelled before the commit

- **WHEN** an attempt satisfies every publication precondition but is cancelled
  before the commit is created
- **THEN** no commit is created, nothing is pushed, and the attempt is recorded as
  cancelled rather than as a blocked publication

#### Scenario: Cancelled between the commit and the push

- **WHEN** an attempt is cancelled after its commit has been created but before the
  push begins
- **THEN** the push does not occur and the attempt is recorded as cancelled, naming
  the commit that exists in the workspace

#### Scenario: Cancellation is not a precondition failure

- **WHEN** an attempt is cancelled during publishing
- **THEN** no publication precondition is named as the cause, and no outcome is
  reported to the pull request that attributes the stop to the work being unfit to
  publish

### Requirement: Outcome reported to GitHub

The system SHALL post a reply to the originating review thread describing the
outcome. The reply SHALL be concise and SHALL distinguish at minimum: a successful
resolution, a failed attempt, and an attempt where the agent judged the feedback
should not be implemented.

A success reply SHALL include the commit identifier, a summary of what changed, and
the validation outcome. A failure reply SHALL identify the stage at which the
attempt failed, give the reason, and state that no changes were pushed.

The reply SHALL NOT contain raw agent transcripts, and SHALL NOT contain
credentials or secret values.

#### Scenario: Successful attempt reported

- **WHEN** an attempt publishes a commit
- **THEN** the reply names the commit, summarizes the change, and reports
  validation results

#### Scenario: Failed attempt reported

- **WHEN** an attempt fails
- **THEN** the reply names the failing stage and reason and states that nothing was
  pushed

#### Scenario: Agent declined the feedback

- **WHEN** the agent concluded the feedback should not be implemented
- **THEN** the reply conveys that no change was pushed and gives the agent's stated
  reason, referencing the local job for full detail

#### Scenario: Transcripts stay local

- **WHEN** an attempt produces extensive agent output
- **THEN** the GitHub reply does not include it and the full output remains
  available locally

### Requirement: Review thread state is not modified

The system SHALL NOT mark a review thread resolved. Publishing a fix and replying
SHALL be the full extent of its interaction with thread state.

#### Scenario: Thread remains unresolved after a successful fix

- **WHEN** an attempt successfully publishes a fix
- **THEN** the review thread's resolution state is unchanged and remains for a
  human to decide

### Requirement: Reporting failure does not corrupt job state

If posting the GitHub reply fails, the system SHALL record the reporting failure
separately from the resolution outcome, and SHALL NOT retract, revert, or re-push
work that was already published.

#### Scenario: Comment posting fails after a successful push

- **WHEN** the commit is pushed but the reply cannot be posted
- **THEN** the job records the push as successful and reporting as failed, and the
  commit is not reverted

### Requirement: Resilient push on moved head

The system SHALL attempt bounded recovery when the pull request head moves or a
push is rejected as non-fast-forward. Recovery SHALL fetch and merge the remote
head, re-inspect the workspace, re-run configured validation, and retry the push.
The loop SHALL allow at most 3 push attempts total. Cancellation SHALL be checked
before recovery operations and SHALL remain distinguishable from publication
failure.

#### Scenario: Clean merge recovers without the agent

- **WHEN** the remote head moved and merges cleanly into the workspace
- **THEN** the system re-validates, retries the push, and records the recovery with the new head identifier

#### Scenario: Retry bound exhausted

- **WHEN** every push attempt in the bound fails with a moved head or a rejection
- **THEN** the attempt fails with `head-changed` or `push-rejected`, no history is rewritten, and no force-push is attempted

#### Scenario: Cancel during recovery stops recovery

- **WHEN** the operator cancels while recovery is merging, re-validating, or about to retry the push
- **THEN** recovery stops at the next boundary between operations and the attempt is recorded as cancelled rather than as a blocked publication

### Requirement: Agent resolves merge conflicts

When the resilient-push merge leaves the workspace conflicted, the system SHALL keep the attempt's agent context available and re-invoke the same attempt's agent with conflict context (the list of unmerged files and conflicting hunks) to resolve the conflicts while preserving both the agent's fix intent and the remote changes. The system SHALL then re-run workspace inspection and all configured validation commands before retrying the push, within the same retry bound.

#### Scenario: Agent resolves conflicts and push succeeds

- **WHEN** the merge conflicts and the re-invoked agent resolves them with validation passing
- **THEN** the system commits the resolution, retries the push, and records the agent-assisted recovery

#### Scenario: Agent cannot resolve within the bound

- **WHEN** conflicts remain or validation keeps failing through the final retry
- **THEN** the attempt fails with `push-rejected` or `head-changed`, the conflicted state is preserved for inspection, and nothing is force-pushed

### Requirement: Recovery validates the exact candidate tree

Before committing a recovery merge, the system SHALL validate the tree represented by the index that will be committed. The validated index tree SHALL remain unchanged through commit, and arbitrary untracked paths SHALL NOT be treated as part of that candidate.

#### Scenario: Recovery introduces a required untracked helper

- **WHEN** local validation succeeds only because a required helper is untracked and absent from the index
- **THEN** publication is blocked unless the helper is staged and included in the validated candidate tree

#### Scenario: Validation mutates or invalidates the isolated candidate

- **WHEN** a validation command succeeds but changes tracked candidate files, or the candidate can no longer be verified
- **THEN** publication is blocked with a labelled synthetic integrity failure naming the command and actionable cause, while the artifact preserves the command's actual exit code and output

### Requirement: Same-head validation failure retains candidate edits

The system SHALL retain the candidate under its private evidence ref on same-head validation failure.
The system SHALL reset only if branch, candidate/parent, remote head, clean status, and no-merge/conflict
guards pass. The reset SHALL preserve exact staged/worktree edits, including force-added ignored files.
If a guard fails, the system SHALL NOT reset. Retries SHALL require same-job/workspace/head checks and
validation before push.

#### Scenario: Same-head failed validation is resumable

- **WHEN** same-head validation fails and all retention guards pass
- **THEN** the candidate remains private, the branch returns to the prepared head with exact staged edits, and nothing is pushed

### Requirement: Candidate integrity failures are actionable

After each configured validation command, candidate integrity SHALL be verified. An integrity failure
SHALL block publication and be recorded separately from the command result with an actionable
diagnostic naming the command. If the command succeeded, the failure SHALL be labelled synthetic while
its actual exit code and output remain available in the validation artifact.

#### Scenario: Validation changes the isolated candidate

- **WHEN** a validation command succeeds but changes tracked candidate files, or candidate integrity cannot be verified
- **THEN** a synthetic validation failure identifies the command and cause, preserves the command's actual exit code and output, and blocks publication
