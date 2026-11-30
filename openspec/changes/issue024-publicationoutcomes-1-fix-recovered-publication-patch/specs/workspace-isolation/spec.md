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

- **WHEN** a workspace exists, is clean, is behind the remote head, and has no
  protected local tip, unresolved transition intent, or unexplained local work
- **THEN** it is updated to the current head commit before the agent runs

#### Scenario: Ordinary clean-behind refresh does not bypass tip protection

- **WHEN** an ordinary refresh finds a clean workspace at a protected tip and the
  remote is ahead, even if the remote history contains that tip
- **THEN** cleanliness and remote ancestry do not admit ordinary reuse or refresh;
  the tip remains durably reachable and preparation fails closed without
  overwriting or discarding it

#### Scenario: An explicit retry finds the latest retained tip

- **WHEN** an explicit retry of the same job finds an isolated workspace clean at
  the exact latest local tip R in that job's retained-work lineage, ownership and
  provenance checks pass, and the observed remote SHA B is a recorded baseline or
  its verified history contains a recorded lineage SHA
- **THEN** the retry preserves and prepares at R, carries R, the full lineage, and
  B separately into publication, and does not push during preparation; R being
  protected does not bar this provenance-qualified retry, and its later
  reconciliation and current-tree validation remain required

#### Scenario: Clean workspace with unresolved local work is not refreshed

- **WHEN** ordinary refresh/reuse or an explicit retry with ineligible,
  ambiguous, or unproven provenance encounters a clean workspace containing an
  unverified, unexplained, or recorded unpublished tip and the remote has moved
  ahead
- **THEN** preparation preserves the tip in a durable reference or quarantined
  workspace and fails closed without refreshing, reusing, or overwriting the
  workspace; only the explicit, same-job, provenance-qualified retry above may
  use its protected tip after ownership checks

#### Scenario: Lost push acknowledgement is reconciled after the remote advances

- **WHEN** a push of recorded tip R has an unconfirmed result, the remote advances
  to descendant D before an explicit retry of the same job, and verified remote
  history contains R
- **THEN** the retry preserves the protected workspace and admits R only after
  provenance and ownership checks, carries R and D as distinct local and remote
  SHAs, then reconciles to D and freshly inspects and validates D; it completes
  without a duplicate push only if there is no remaining work to publish, those
  checks pass, and the authoritative remote still names D

#### Scenario: Remote changed before retry preparation

- **WHEN** the remote SHA differs from the most recent recorded baseline before retry preparation
- **THEN** a provenance-qualified explicit retry admits it only if it matches
  another recorded baseline or verified history contains a recorded lineage SHA;
  otherwise it fails closed without resetting, pushing, or discarding any
  retained tip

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

A clean ordinary no-op with no protected local tip, unresolved transition
intent, or unexplained work may make a recorded fast-forward to the exact current
authoritative remote tip without entering push recovery; it SHALL then repeat
inspection and validation on that tip and verify the remote still names that
SHA before reporting `no-changes`. This refresh is not permitted when local
edits or any protected or unexplained commit exists.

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

#### Scenario: Clean ordinary no-op without protected work observes a moved remote

- **WHEN** an ordinary attempt has no edits to publish, no protected local tip,
  unresolved intent, or unexplained work, and the remote moved after preparation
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

### Requirement: Unsafe workspace state halts the job

If the workspace cannot be brought to the expected state safely — it contains
uncommitted modifications from a previous attempt, is in a conflicted or detached
state, has diverged from admissible remote history, or is not a valid git checkout
— the system SHALL fail the job with a specific reason rather than discarding the
workspace contents.

Recovery from such a state SHALL require an explicit operator action, except that
an explicit retry MAY resume recorded uncommitted edits from an eligible previous
attempt of the same job through either ordinary dirty-resume admission or
retained-base dirty-resume admission. Both paths require that the prior attempt
was interrupted, cancelled, ended abruptly while running (a timeout or nonzero
agent exit), or was blocked from publishing because validation failed; that it
recorded uncommitted changes; and that its deterministic workspace path, expected
branch, and same-job provenance still match. The workspace SHALL have no
unresolved invocation or quarantine; workspace ownership and provenance SHALL be
established; it SHALL be on the expected branch and have no conflicts or unmerged
entries. The actual local HEAD SHALL equal that attempt's exact recorded prepared
local SHA.

Ordinary dirty-resume admission does not require retained-commit lineage. It SHALL
be allowed only when the recorded prepared SHA P, the current pull-request head,
and the independently fetched authoritative remote SHA B all match exactly, and
the workspace remains at P. For legacy attempts whose new recovery-lineage fields
are absent or null, the system SHALL use only the pre-existing recorded prepared
head, workspace path, branch, same-job provenance, and eligible outcome for this
ordinary path. Missing legacy lineage fields SHALL NOT be treated as proof of
retained-commit provenance or admit a retained-base retry.

Retained-base dirty-resume admission has additional requirements: the prepared
local SHA R SHALL be the exact latest eligible tip in that same job's durable
retained-work lineage, and the separately fetched remote SHA B SHALL either be a
recorded lineage baseline or have verified history containing a recorded lineage
SHA. R and B SHALL be recorded and checked separately; their difference alone
does not make the workspace diverged, but a remote move does not authorize
refreshing or merging B over dirty edits during preparation. After admission, the
retry preserves the edits on R and uses the normal publication/reconciliation
path, with fresh inspection and validation of any resulting tree.

If ordinary admission does not match because the current pull-request head has
moved from P, the system SHALL NOT resume those edits as retained work. It SHALL
preserve the existing guarded quarantine-and-refresh behavior for eligible
stranded ordinary edits when fetched remote state matches the refreshed head and
no protected local commit tip would be lost; otherwise it fails closed and
preserves the workspace. A remote mismatch without a matching refreshed
pull-request head SHALL NOT authorize ordinary resume or refresh over dirty edits.
A mismatch, ambiguous lineage, unrelated job, failed ownership check, conflict,
or quarantine SHALL fail closed without discarding work. Validation failures are
eligible only under the applicable ordinary or retained-base path above; no other
publishing failure SHALL be admitted. A blocked publication that retained
nothing or found the workspace inconsistent SHALL continue to halt the retry.

#### Scenario: Leftover modifications without an abrupt-run retry

- **WHEN** preparation finds uncommitted modifications without a retry admitted
  by the conditions above
- **THEN** the job fails with a reason identifying the unexpected state, the
  modifications are preserved, and no agent runs

#### Scenario: Retry resumes an attempt that failed validation

- **WHEN** an ordinary first attempt prepared at B leaves uncommitted edits after
  validation fails without creating or pushing a commit, and an explicit retry
  finds the same job, recorded workspace and branch, workspace HEAD B, and current
  pull-request and authoritative remote heads both still B
- **THEN** the retry resumes those edits without requiring retained-work lineage,
  does not refresh the dirty workspace, and freshly inspects and validates the
  resulting tree under the normal publication rules

#### Scenario: Retry resumes an abruptly ended attempt

- **WHEN** an eligible ordinary attempt is interrupted or cancelled after
  recording uncommitted edits at prepared SHA B, and the explicit same-job retry
  finds the recorded workspace and branch unchanged with current pull-request and
  authoritative remote heads still at B
- **THEN** the retry resumes the edits on B without requiring retained-work
  lineage, while retaining the ownership, quiescence, conflict, quarantine, and
  publication checks

#### Scenario: Migrated legacy row admits only ordinary dirty resume

- **WHEN** an eligible migrated attempt has null new lineage fields but its
  pre-existing prepared SHA, workspace path, branch, and same-job provenance match
  an ordinary dirty workspace at unchanged pull-request and remote head B
- **THEN** the retry may resume the edits through ordinary admission using those
  pre-existing facts, but SHALL NOT infer that the row proves any retained-commit
  lineage or admit a retained-base resume

#### Scenario: Retained-base dirty retry keeps local R separate from remote B

- **WHEN** a validation-failed retry has uncommitted edits on the exact latest
  eligible same-job lineage tip R, the workspace HEAD remains R, and current
  remote SHA B is admitted by the lineage checks, whether or not B differs from R
- **THEN** the retry keeps the edits on R, records R and B separately, and runs
  against the retained workspace without refreshing it to B; the existing
  same-job, ownership, conflict, quarantine, and current-remote checks remain in
  force

#### Scenario: Unrelated job cannot resume dirty edits

- **WHEN** a retry for another job encounters dirty edits whose recorded attempt,
  workspace provenance, or eligible outcome belongs to a different job
- **THEN** it fails with the unexpected-state reason, preserves the edits, and
  does not run the agent or infer retained-work lineage

#### Scenario: Retained-base retry resumes an abruptly ended attempt

- **WHEN** an explicit retry follows an interrupted, cancelled, or abruptly ended
  running attempt, and its exact prepared local SHA remains the latest eligible
  same-job lineage tip with the remote admitted by lineage checks
- **THEN** the retry preserves the retained modifications, prepares the workspace
  at that local SHA without discarding them, and runs the agent there

#### Scenario: Another publishing failure does not admit a resume

- **WHEN** a retry follows a publishing failure other than validation failure and
  the workspace holds uncommitted modifications
- **THEN** the retry fails with the unexpected-state reason and the modifications
  are preserved

#### Scenario: Retry after a moved head quarantines stranded work and refreshes

- **WHEN** an ordinary dirty retry follows a `head-changed` failure or validation
  failure on a superseded PR head, the workspace is on the expected branch
  without conflicts, fetched remote state matches the refreshed PR head, and no
  protected local commit tip would be lost by the guarded reset
- **THEN** the system fetches remote state, preserves the stranded edits as a
  recorded quarantine artifact, resets only through the guarded reset path, and
  runs the agent on the current head rather than treating the edits as retained
  lineage

#### Scenario: Conflicted workspace

- **WHEN** the workspace is in a conflicted or unmerged state
- **THEN** the job fails with a specific reason and leaves the state intact for
  inspection

#### Scenario: Operator resets a workspace explicitly

- **WHEN** an operator explicitly requests that a workspace be discarded and
  recreated after confirming no protected tip remains or recording its audited
  disposal
- **THEN** the workspace is removed and rebuilt only through the guarded reset
  path, and the action is recorded
