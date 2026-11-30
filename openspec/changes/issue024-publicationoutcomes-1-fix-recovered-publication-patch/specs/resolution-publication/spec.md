## MODIFIED Requirements

### Requirement: Agent success is not command success

The system SHALL evaluate the outcome of an attempt independently of the agent's
own report. A successful agent exit SHALL NOT by itself authorize publication.

#### Scenario: Agent reports success but changed nothing

- **WHEN** the agent exits successfully, workspace and PR checks and configured validation pass, the workspace has no modifications, and there is no eligible retained commit
- **THEN** nothing is committed or pushed, and the outcome records that no changes
  were made

#### Scenario: Agent reports success but validation fails

- **WHEN** the agent exits successfully and configured validation fails
- **THEN** nothing is pushed and the attempt is recorded as failed at validation

### Requirement: Publication preconditions

The system SHALL publish results only when all of the following hold. If any fails,
nothing SHALL be committed or pushed.

- The agent exited successfully.
- The workspace contains modifications or holds an eligible retained commit to publish.
- Workspace inspection found no inconsistent state.
- All configured validation commands succeeded.
- The target branch is verified at the remote head observed during workspace preparation, subject to verified recovery of a retained commit already at that ref.
- The pull request is still open and names the expected head branch.

#### Scenario: Any precondition failure blocks publication

- **WHEN** any publication precondition is not satisfied
- **THEN** no commit is pushed and the recorded outcome names the precondition that
  failed

### Requirement: Commit and push policy

When publication proceeds for new edits, the system SHALL create a commit in the
workspace with a deterministic, attributable message that references the
originating review comment and SHALL push it to the existing pull request head
branch. When a clean retry publishes a retained commit, the system SHALL reuse
that commit. The resulting commit identifier SHALL be recorded.

The system SHALL NOT force-push, SHALL NOT rewrite existing history, SHALL NOT
create or delete branches, and SHALL NOT merge the pull request.

Commit author name and email SHALL come from explicit configuration independently
of both the dedicated GitHub API identity and the Git transport credentials used
to push. This SHALL permit published commits to be attributed to a configured
human whose email is verified by GitHub.

#### Scenario: Successful publication

- **WHEN** all publication preconditions hold and the workspace contains new edits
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

### Requirement: Outcome reported to GitHub

The system SHALL post a concise reply to the originating review thread
describing the outcome. It SHALL distinguish a successful resolution, a failed
attempt, and an attempt where the agent judged the feedback should not be
implemented.

A success reply SHALL include the commit identifier, a summary of what changed,
and the validation outcome. A failure reply SHALL identify the stage and
reason, and SHALL describe what was published or remains unconfirmed according
to the attempt's evidence.

The reply SHALL NOT contain raw agent transcripts, credentials, or secret values.

#### Scenario: Successful attempt reported

- **WHEN** an attempt publishes a commit
- **THEN** the reply names the commit, summarizes the change, and reports
  validation results

#### Scenario: Failed attempt reported

- **WHEN** an attempt fails
- **THEN** the reply names the failing stage and reason and states that nothing
  was pushed when the attempt can establish that result

#### Scenario: Remote result is unconfirmed

- **WHEN** a push may have reached the remote but the result cannot be verified
- **THEN** the failure reply reports the uncertainty and identifies the relevant commit

#### Scenario: Agent declined the feedback

- **WHEN** the agent concluded the feedback should not be implemented
- **THEN** the reply conveys that no change was pushed and gives the agent's stated
  reason, referencing the local job for full detail

#### Scenario: Transcripts stay local

- **WHEN** an attempt produces extensive agent output
- **THEN** the reply omits the raw transcript and secret values, and the full
  captured output remains available locally under existing retention rules

## ADDED Requirements

### Requirement: Retained publication evidence is durable

A retry SHALL publish only retained work backed by its own job's prior-attempt
record and the current inspection and validation results. It SHALL durably
record the source attempt, commit and publication result. The console and PR
reply SHALL distinguish a verified recovery push, an eligible commit already
present at the remote ref, and a failed or unconfirmed publication.

#### Scenario: Recovery publishes a retained commit

- **WHEN** a prior attempt created a validated commit and its push failed, the retry finishes with no new edits and passes validation, and a fast-forward push of the retained commit is verified at the target ref
- **THEN** the retry succeeds, records the recovered SHA and its source attempt, and reports the recovered publication without creating another commit

#### Scenario: Recovery includes fresh validated edits

- **WHEN** a retry builds additional edits on an eligible retained commit and passes the publication checks
- **THEN** ordinary commit and push rules apply to the new edits, and the attempt records the published tip and the retained commit it includes

#### Scenario: Retry fails a check or is cancelled before publication

- **WHEN** the retry fails agent execution, validation or a safety check, or observes cancellation before the recovery push starts
- **THEN** it records the failure or cancellation and starts no recovery push

#### Scenario: Recovery push fails or cannot be verified

- **WHEN** the recovery push fails or the remote result cannot be verified
- **THEN** the attempt records the failure and available publication evidence without claiming verified success, and retains the commit for inspection

#### Scenario: Published recovery cannot be reported

- **WHEN** a recovery push is verified and the GitHub reply cannot be posted
- **THEN** the attempt remains successful with its recovered commit recorded and reporting marked failed separately

### Requirement: Git publication failure details are actionable and redacted

Ordinary and recovery push failures SHALL retain available Git exit and stderr
details for local diagnosis. The detail SHALL be bounded and redacted before it
is persisted or displayed. GitHub replies SHALL give the failure stage and safe
reason without exposing raw Git diagnostics.

#### Scenario: Git rejects a recovery push with a diagnostic

- **WHEN** Git exits unsuccessfully and stderr contains a useful rejection message and a credential
- **THEN** the attempt remains failed and the local console shows the exit status and useful diagnostic with the credential removed
