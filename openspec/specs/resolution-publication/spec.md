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

The system SHALL publish results only when all of the following hold. If any fails,
nothing SHALL be pushed. A local candidate commit may exist when a later precondition
fails, but it SHALL remain private and SHALL NOT be published automatically by a retry.

- The agent exited successfully.
- The workspace contains modifications.
- Workspace inspection found no inconsistent state.
- All configured validation commands succeeded.
- The pull request head commit is unchanged from workspace preparation.
- The pull request is still open.

#### Scenario: Any precondition failure blocks publication

- **WHEN** any publication precondition is not satisfied
- **THEN** no commit is pushed and the recorded outcome names the precondition that
  failed

### Requirement: Commit and push policy

When publication proceeds, the system SHALL create a commit in the workspace with a
deterministic, attributable message that references the originating review comment,
and SHALL push it to the existing pull request head branch. The resulting commit
identifier SHALL be recorded.

The system SHALL NOT force-push, SHALL NOT rewrite existing history, SHALL NOT
create or delete branches, and SHALL NOT merge the pull request.

Commit author name and email SHALL come from explicit configuration independently
of both the dedicated GitHub API identity and the Git transport credentials used
to push. This SHALL permit published commits to be attributed to a configured
human whose email is verified by GitHub.

#### Scenario: Successful publication

- **WHEN** all publication preconditions hold
- **THEN** a commit is created and pushed to the pull request head branch and its
  identifier is recorded on the attempt

#### Scenario: Human attribution with bot publication

- **WHEN** the orchestrator uses a dedicated bot for GitHub API operations and the
  commit author is configured as a human developer
- **THEN** the commit records the configured human name and email while the bot
  remains the identity that polls and reports through the GitHub API

#### Scenario: Push rejected

- **WHEN** the push is rejected by the remote
- **THEN** the attempt fails with a reason identifying the rejection, no history is
  rewritten, and no force-push is attempted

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
