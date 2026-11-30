## MODIFIED Requirements

### Requirement: Agent success is not command success

The system SHALL evaluate the outcome of an attempt independently of the agent's
own report. A successful agent exit SHALL NOT by itself authorize publication.

#### Scenario: Agent reports success but changed nothing

- **WHEN** the agent exits successfully, workspace and PR checks and configured validation pass, the workspace has no modifications, there is no eligible retained lineage, and local HEAD and the inspected workspace snapshot still match the prepared state and authoritative remote tip
- **THEN** nothing is committed or pushed, and the outcome records that no changes
  were made

#### Scenario: Agent reports success but validation fails

- **WHEN** the agent exits successfully and configured validation fails
- **THEN** nothing is pushed and the attempt is recorded as failed at validation

### Requirement: Publication preconditions

The system SHALL create or publish results only at the phase whose preconditions
hold. A failed pre-commit check SHALL prevent a new commit and push. A failed
post-commit check SHALL prevent the push and retain the already-created local
commit for inspection.

The following preconditions apply at the corresponding commit, push, or no-push
completion boundary. A new orchestrator-owned commit requires publishable
workspace modifications; that requirement is evaluated before commit creation,
not after it. A clean workspace after commit creation does not invalidate a
pushable intended commit.

- The agent exited successfully.
- Before creating a new ordinary commit, the workspace contains modifications.
  A retained or recovery tip may instead be published without new workspace
  modifications only when it is the exact latest admitted tip in its durable
  lineage. Remote ancestry of an older retained SHA alone does not satisfy this
  condition or prove that its changes remain in the current tree.
- Workspace inspection found no inconsistent state.
- All configured validation commands succeeded.
- Before an orchestrator-owned commit, local HEAD is the exact prepared local
  SHA (the prepared baseline or latest eligible retained tip), and the
  index/worktree snapshot used by inspection is unchanged. An ordinary commit
  may move HEAD only after these checks pass; the orchestrator durably records
  its exact intended SHA and provenance before push.
- A push requires a durable, validated, orchestrator-owned intended SHA: either
  a newly created ordinary commit or an admitted retained/recovery tip. At the
  push boundary, local HEAD is still that exact recorded intended SHA and the
  push targets that SHA. The intended commit's tree SHALL equal the exact tree
  covered by inspection and validation. If commit creation (including a Git
  hook) changes the committed tree, the system SHALL refuse the push and retain
  the commit for inspection unless that committed tree is freshly inspected and
  validated before publication. A recovery transition is durably linked to its
  source tip and remote SHA, then freshly inspected and validated before it may
  be pushed. An unexplained agent, reset, validation, or candidate-replacement
  transition fails closed.
- The authoritative remote ref matches the observed baseline, or publishable
  work is reconciled through the bounded resilient-push loop. For a clean
  no-op, a moved remote may be fast-forwarded without pushing, followed by fresh
  inspection and validation; the remote must still name that refreshed SHA
  before `no-changes` is reported, otherwise the attempt takes a non-publishing
  safety disposition. A retained SHA being an ancestor of the remote is not
  proof that the current intended tip or validated tree is present. Any no-push
  completion requires no remaining edits or commits to publish and fresh
  inspection and validation of the workspace reconciled to the authoritative
  tip.
- The pull request is still open and names the expected head branch, and
  cancellation has not been observed, at each commit, merge, push, and no-push
  completion boundary.

At each such boundary the system SHALL re-read the pull request state and head
branch, authoritative remote ref, and cancellation signal before starting the
next action. Stale or unavailable facts SHALL fail closed unless the applicable
bounded reconciliation or clean no-op refresh path resolves them.

#### Scenario: Any precondition failure blocks publication

- **WHEN** any publication precondition is not satisfied
- **THEN** the next commit or push is not started, any already-created eligible
  local commit is retained, and the recorded outcome names the failed
  precondition

#### Scenario: A clean tree has unexplained local HEAD movement

- **WHEN** the agent or a validation command creates, resets, or replaces local HEAD after preparation, even if the worktree is clean and the remote is unchanged
- **THEN** the attempt fails closed with a provenance reason and is not classified as `no-changes` or published

#### Scenario: Validation changes the inspected workspace snapshot

- **WHEN** validation changes the index or worktree after independent inspection and no supported recovery transition accounts for the change
- **THEN** the inspection is stale, publication and `no-changes` classification are refused, and the attempt records the provenance failure

#### Scenario: Ordinary commit is pushed from a clean post-commit workspace

- **WHEN** an ordinary attempt has new edits and all pre-commit checks pass
- **THEN** the orchestrator creates and records the intended commit SHA and its
  validated tree, rechecks PR state, remote state, and cancellation, verifies
  HEAD and the commit tree still equal those recorded facts, and pushes exactly
  that SHA even though the workspace is clean after commit

#### Scenario: Commit hook changes the validated tree

- **WHEN** a commit hook changes staged content so the created commit's tree
  differs from the tree covered by inspection and validation
- **THEN** the system does not push that commit, retains it for inspection, and
  records the tree mismatch unless it freshly inspects and validates the
  committed tree before a later push

#### Scenario: HEAD drifts after the orchestrator commit

- **WHEN** local HEAD changes after the intended commit is recorded and before
  the push boundary
- **THEN** the attempt fails closed without pushing the drifted HEAD and retains
  the intended commit and unexplained local work for inspection

#### Scenario: Clean ordinary no-op sees a moved remote

- **WHEN** an ordinary attempt has no edits and discovers that the remote moved
  after preparation
- **THEN** it does not start a push-recovery loop; it may fast-forward to the
  authoritative tip and freshly inspect and validate it before reporting
  `no-changes` only if the remote still names that tip, otherwise it records a
  non-publishing safety disposition

### Requirement: Commit and push policy

When publication proceeds for new edits, the system SHALL create a commit in the
workspace with a deterministic, attributable message that references the
originating review comment, durably record its exact intended SHA, and push that
SHA to the existing pull request head branch after rechecking PR state, remote
state, and cancellation. When a clean retry publishes retained work, the system
SHALL reuse the exact latest eligible lineage tip. If the remote already
contains an older retained SHA but there are fresh edits or a newer local tip,
the system SHALL reconcile and publish the current intended tip; it SHALL NOT
classify historical ancestry as an already-present completion. A no-push
completion is permitted only when there are no remaining edits or commits to
publish and the workspace has been reconciled, inspected, and validated at the
authoritative remote tip. A moved remote SHALL use the bounded
resilient-push loop only while publishable work exists: fetch and merge the
remote head into the workspace, durably record the transition, re-inspect and
re-run validation, then retry within the configured bound. A retained lineage
SHA SHALL remain an ancestor of any resulting recovery tip; recovery merges and
conflict-resolution commits SHALL be recorded as transitions and SHALL NOT
rewrite existing history. The resulting intended tip identifier SHALL be
recorded.

The system SHALL NOT force-push, rebase, or rewrite existing history, SHALL NOT
create or delete branches, and SHALL NOT merge the pull request. A local merge
used only to integrate the moved remote head is permitted.

Commit author name and email SHALL come from explicit configuration independently
of both the dedicated GitHub API identity and the Git transport credentials used
to push. This SHALL permit published commits to be attributed to a configured
human whose email is verified by GitHub.

#### Scenario: Successful publication

- **WHEN** all publication preconditions hold and there is a validated intended
  commit to publish, whether newly created or admitted retained work
- **THEN** that exact intended commit is pushed to the pull request head branch
  and its identifier is recorded on the attempt

#### Scenario: An older retained SHA is present while fresh edits remain

- **WHEN** the authoritative remote contains the original retained SHA but the
  retry has fresh edits or a newer retained lineage tip
- **THEN** it reconciles and publishes the current validated intended tip instead
  of returning an already-present success without publishing the remaining work

#### Scenario: Human attribution with bot publication

- **WHEN** the orchestrator uses a dedicated bot for GitHub API operations and the
  commit author is configured as a human developer
- **THEN** the commit records the configured human name and email while the bot
  remains the identity that polls and reports through the GitHub API

#### Scenario: Push rejected

- **WHEN** a push is rejected as non-fast-forward
- **THEN** the attempt enters the bounded resilient-push loop and fails with a reason identifying the rejection only if recovery exhausts its bound; no history is rewritten and no force-push is attempted

#### Scenario: Push rejected for another reason

- **WHEN** a push is rejected for a reason other than a recoverable non-fast-forward
- **THEN** the attempt fails with a reason identifying the rejection, no history is rewritten, and no force-push is attempted

#### Scenario: Retained retry recovers a moved remote

- **WHEN** a retry starts from the exact latest eligible retained-work lineage tip and the authoritative remote head moves after preparation
- **THEN** the bounded resilient-push loop merges the remote head, re-inspects and revalidates, and publishes only if the lineage remains in the resulting history; otherwise the attempt fails with every retained tip preserved and no force-push

#### Scenario: Retry recovers a durable later tip after an interrupted push

- **WHEN** an earlier attempt retained SHA R, a retry durably records a recovery
  transition from R to validated merge tip M, and the push fails or the process
  stops before its result is confirmed
- **THEN** a later explicit retry selects exact tip M from the durable lineage,
  re-inspects and revalidates it, preserves R as an ancestor, and continues only
  within the bounded reconciliation and publication rules

#### Scenario: Three-attempt recovery preserves a newer unpublished tip

- **WHEN** attempt one retains R after a rejected push, attempt two reconciles a
  moved remote into M and then its push fails, is cancelled, or is interrupted
  before publication is confirmed
- **THEN** attempt two durably records the R-to-M transition and its validation
  and push state before termination; a third explicit retry selects exact M,
  re-inspects and revalidates it, preserves R in history, and continues within
  the recovery bound without discarding or republishing unexplained work

#### Scenario: Restart between recovery commit and push-intent persistence

- **WHEN** the process restarts after creating recovery tip M but before persisting
  push intent
- **THEN** a durable transition intent written before the merge allows M to be
  matched as the unique supported result of its exact source tip and remote SHA;
  the retry records M with validation pending and revalidates it before
  publication, while an unmatched or ambiguous local tip fails closed and is
  preserved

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
record and current inspection and validation. Each supported transition SHALL
record its source attempt and tip, observed remote SHA, exact resulting tip,
validation result or pending state, and push state before the attempt
terminates. A retry SHALL select only the latest eligible exact local tip and
re-inspect/revalidate it before publication.

#### Scenario: Recovery publishes the latest retained tip

- **WHEN** a prior attempt created a validated lineage tip and its push failed, the retry finishes with no new edits and passes validation, and publication of that exact tip is verified at the target ref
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

#### Scenario: Reclamation cannot remove an unpublished retained lineage

- **WHEN** a terminal attempt has an eligible retained lineage whose latest tip is failed or unconfirmed and the workspace otherwise meets age and cleanliness criteria
- **THEN** automatic reclamation retains the workspace and all lineage tips and records the protection reason until publication is verified or the operator explicitly disposes of the retained work

#### Scenario: Published recovery cannot be reported

- **WHEN** a recovery push is verified and the GitHub reply cannot be posted
- **THEN** the attempt remains successful with its recovered commit recorded and reporting marked failed separately

### Requirement: Current publication evidence names the intended tip

The system SHALL distinguish presence of the exact current intended tip from
historical ancestry of an earlier retained SHA. An ancestor's presence alone
does not prove that the current tree is effective or validated. The console and
PR reply SHALL distinguish verified recovery publication, exact intended-tip
presence, and failed or unconfirmed publication.

#### Scenario: Publication facts identify distinct SHAs

- **WHEN** a retained SHA is reachable from a later remote descendant
- **THEN** the system records retained-SHA reachability, exact intended-SHA
  reachability, the authoritative remote ref's current SHA, and validation
  bound to the exact inspected tree SHA as separate facts; none implies the
  others or proves that the later tree preserves the retained change

#### Scenario: Current remote descendant is validated before no-push completion

- **WHEN** the remote contains an eligible retained SHA but is at a later tip and
  no local edits or commits remain to publish
- **THEN** the workspace is reconciled to the exact remote tip and that current
  tree is freshly inspected and validated before no-push completion

#### Scenario: Retained ancestor does not prove the fix remains effective

- **WHEN** the current remote descendant changes or reverts the retained fix
- **THEN** the system inspects and validates the current remote tree rather than
  inferring success from ancestry; if current inspection or configured
  validation detects the changed or reverted fix, success is withheld and the
  retained lineage remains available for inspection

### Requirement: Git publication failure details are actionable and redacted

Ordinary and recovery push failures SHALL retain available Git exit and stderr
details for local diagnosis. The detail SHALL be bounded and redacted before it
is persisted or displayed. GitHub replies SHALL give the failure stage and safe
reason without exposing raw Git diagnostics.

#### Scenario: Git rejects a recovery push with a diagnostic

- **WHEN** Git exits unsuccessfully and stderr contains a useful rejection message and a credential
- **THEN** the attempt remains failed and the local console shows the exit status and useful diagnostic with the credential removed
