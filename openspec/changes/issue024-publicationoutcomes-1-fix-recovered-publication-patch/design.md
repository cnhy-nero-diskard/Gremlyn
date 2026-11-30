# Design

## Context

`prepareWorkspace` currently fast-forward pushes a clean local HEAD ahead of the expected SHA. Its return value carries only the prepared HEAD. Later, `publishIfEligible` handles dirty-tree commits, and `runAttempt` records only the push performed through that path. The queue already serializes attempts for the same repository and PR.

## Goals / Non-Goals

- Use the existing publication and cancellation boundary for retained work.
- Retain attributable publication and diagnostic facts independently of GitHub reply delivery.
- Apply and archive `resilient-push-on-head-changed` first. Retained retries use its bounded fetch/merge/revalidate loop only when publishable work exists; the original retained SHA remains attributable through each transition.

## Decisions

### Discover retained work during preparation

In `ResolutionOrchestrator`, use an explicit retry of the same job and prior attempt evidence to qualify retained work. Match the isolated workspace, branch and exact local HEAD to the latest eligible tip in a durable lineage, not just the original retained SHA. Use prior publication-stage evidence to establish provenance, then run current inspection and configured validations. Existing quarantine, branch, ownership and workspace checks still govern admission. A local descendant of the base alone cannot establish provenance. At retry preparation, admit a changed remote only when its exact SHA matches a recorded lineage baseline or its history is verified to contain a recorded lineage SHA; otherwise fail closed and preserve all local work.

Carry the candidate, source attempt, full lineage, local prepared SHA R and independently fetched remote SHA B through preparation. Ordinary refresh/reuse is allowed only when no protected tip or unresolved intent could be overwritten; a clean workspace behind a remote descendant is not an exception. A protected tip remains durable even when it is not eligible for publication. An explicit retry of the same job may use its exact, provenance-qualified tip only after ownership checks and durable preservation are established. An ineligible or ambiguous retry must fail closed without refreshing or overwriting it. This separates admission from preservation: a tip that cannot be published still needs a durable ref or quarantined workspace until verified published or audited disposal. Recording a preparation-time push would fix the missing accounting, but staging the commit locally until publishing also gives the retry the existing validation and cancellation boundaries.

Keep ordinary dirty-resume admission separate from retained-base dirty-resume admission. For an ordinary retry, preserve the existing same-job path for eligible interrupted, cancelled, abruptly ended, or validation-failed attempts that recorded uncommitted edits: the workspace path and branch must match, local HEAD must equal the attempt's exact prepared SHA P, and the current PR head and independently fetched remote SHA B must still equal P. This path needs no retained-commit lineage. For migrated rows with null new lineage fields, use only the pre-existing prepared-head, workspace, branch, same-job, and outcome facts for this ordinary admission; never infer retained-commit provenance from missing fields.

For dirty edits on a retained base, require an explicit retry of the same job and compare workspace HEAD with that attempt's exact prepared local SHA R, which must be the latest eligible tip in the job's durable lineage. Fetch and record remote SHA B independently, admitting it only if it is a recorded lineage baseline or verified history contains a recorded lineage SHA. R and B may differ; that difference alone is not divergence and does not authorize merging or refreshing B over dirty edits during preparation. Both paths retain workspace identity, branch, attempt provenance, eligible outcome, ownership/quiescence, no-conflict, and no-quarantine checks. If the PR head has moved from P, preserve the existing guarded quarantine-and-refresh path for eligible stranded ordinary edits only when fetched remote state matches the refreshed PR head and no protected local commit would be lost; a remote-only mismatch is not permission to resume or refresh over dirty edits. Otherwise fail closed and preserve the edits. Ambiguous lineage, unrelated jobs, and unproven retained tips gain no resume path.

Before classifying a no-op or creating an orchestrator commit, verify that local HEAD is still the exact prepared SHA and that the index/worktree snapshot has not drifted since independent inspection. Require workspace modifications before creating a new ordinary commit, but do not require modifications after commit creation. Record the exact orchestrator-created intended SHA, provenance, and the tree SHA covered by inspection and validation before attempting its push; at the push boundary verify HEAD still equals that SHA and the commit's tree still equals the validated tree, then push that exact SHA. A commit hook that changes staged content therefore blocks publication unless the resulting committed tree is freshly inspected and validated. A changed HEAD or snapshot fails closed unless it is a durable recovery transition followed by fresh inspection and validation. This rejects agent-created or reset commits, validation-side movement, and replacement of a retained candidate even when the tree is clean.

Each supported local transition has durable lineage containing its source tip and attempt, source/observed remote SHA, exact resulting local tip, transition kind, validation evidence for the resulting tree, and publication state. Persist a recovery-transition intent before merge or commit creation, then persist the resulting tip before a push can start. Before an attempt can terminate, persist its latest inspection/validation result (or an explicit pending state) and push state for every lineage tip. If restart occurs between recovery commit creation and push-intent persistence, reconcile HEAD only against that prior intent and its exact source/remote evidence, then re-inspect and revalidate; an unmatched or ambiguous tip fails closed and remains protected even though it is ineligible for publication. A later explicit retry selects the latest exact eligible lineage tip. Protect all recorded unpublished tips, unresolved intents, and unexplained or unverified local commits with durable refs or an equivalent quarantined copy; do not reclaim or overwrite them merely because their provenance is insufficient for admission. A failed or unconfirmed newer tip does not replace or erase the original retained SHA's provenance; all such tips remain protected until publication is verified or audited disposal is recorded.

Failure, cancellation, or interruption after a recovery commit MUST leave its
transition and exact tip recoverable for the next explicit retry. A local SHA
that cannot be uniquely explained by the durable transition intent remains
ineligible for publication and is preserved for inspection in a durable ref or
quarantined workspace; refresh and reclamation must not discard it. If the remote moved
before retry preparation, its exact tip is admitted only at a recorded baseline
or when verified history contains a recorded lineage SHA; admission does not
replace publication-boundary reconciliation or current-tree validation.

For an unconfirmed push of R followed by remote advancement to descendant D before
the retry, same-job lineage admission may prepare the protected workspace at R
only after ownership and preservation checks. Carry R and D separately, do not
push during preparation, then reconcile to D and freshly inspect and validate its
tree. A lost acknowledgement is not reason to duplicate a push when exact intended
tip presence and the current validated remote state establish completion.

### Verify and record publication at the publishing boundary

At every commit, recovery, push, and no-push completion boundary, recheck that the PR is open on the expected branch, the authoritative remote ref is known, and cancellation has not arrived. Read the exact remote branch ref through Git. Remote ancestry of R proves only that R is present; it does not prove a later remote tree contains the effective fix, that a newer intended tip is present, or that the current tree was validated. Reconcile to the authoritative tip and inspect/revalidate its current tree before reporting current success. If there are no remaining edits or commits to publish and the reconciled, validated local tip equals the authoritative tip, complete without pushing. Fresh edits on R or a later retained tip require normal bounded reconciliation and publication even if R is already remote. Run the bounded resilient-push loop only when publishable work exists; keep the retained lineage in resulting history, record each transition, and never force-push or rewrite history.

Presence of R, presence of an exact intended tip, the current remote ref SHA,
and validation of the current tree SHA are separate evidence. A clean descendant
retry may finish without a push only after moving to the authoritative tip and
revalidating that exact tree with no remaining edits or commits; fresh edits
always remain publishable work even if R is already reachable remotely.

Separate the pre-commit and post-commit guards. Before an ordinary orchestrator commit, HEAD and the inspected snapshot must still equal the prepared state. Afterward, compare HEAD with the recorded intended SHA and compare the commit tree with the exact tree covered by inspection and validation; a mismatch blocks push unless that committed tree is freshly inspected and revalidated. A clean ordinary no-op with a moved remote never enters push recovery: it can record a fast-forward to the exact remote tip and freshly inspect/revalidate, reporting `no-changes` only if the remote still names that SHA, or end in a non-publishing safety disposition. Recheck PR, remote, and cancellation at both phase boundaries and each recovery/push iteration, including before no-push completion. A clean post-commit worktree is expected and does not block a valid push.

Automatic reclamation is not publication evidence. Protect every recorded unpublished tip, unresolved transition intent, and unexplained or unverified local commit, regardless of publication eligibility, terminal status, age, branch reachability, or whether the workspace is a linked worktree or fallback clone. Workspace reuse and refresh follow the same preservation rule. Use durable refs or an equivalent quarantined copy; if provenance or reachability cannot be established, refuse reclamation. Keep the original retained SHA and every newer unpublished recovery tip until publication is verified or explicit, audited operator disposal is recorded.

Record the intended SHA and provenance before the push, then persist the result at the push boundary. For a recovery push, re-read the remote ref to verify the result. Preserve whether the remote contains that exact intended SHA, Git acknowledged a push, or remote confirmation was unavailable; presence of only an older ancestor is separate evidence. An interrupted attempt can still retain those facts. On a later explicit retry, verified presence of the exact intended SHA can reconcile a lost acknowledgement without falsely attributing a new push.

Extend attempt storage and projections without overloading `pushed` as an assertion that this attempt sent a commit when it merely observed remote presence. GitHub reply delivery uses its own status. Record the publication outcome even if posting fails, and avoid a success reply until the publication evidence is established.

### Carry Git failure details to the local console

Preserve the subprocess exit code and bounded stderr through both the normal push path and recovery handling. Redact using configured secrets and credential-shaped patterns before persisting or logging. Put the sanitized detail on the attempt using the existing failure-detail projection. Use the established failure reason in GitHub replies and omit subprocess payloads there. Exit status alone cannot classify a rejection as a moved head.

## Risks / Trade-offs

- GitHub PR metadata can lag the remote branch. Verify the SHA through Git and use GitHub for PR state and branch identity.
- A retained retry can encounter a remote move after preparation. Applying the resilient-push change first gives both plans one bounded recovery contract; exhaustion fails without deleting the retained candidate or force-pushing.
- Git and SQLite cannot update atomically. Persist transition intent before local recovery changes, then use authoritative ref verification to reconcile restart outcomes. A branch that has moved again is treated according to recorded lineage and current safety checks.
- A retry now waits for its checks before publishing retained work. It keeps every lineage tip available for inspection if a check fails or the operator cancels.

## Migration Plan

Add nullable recovery evidence for new attempts and preserve historical attempt records. Use the existing committed SHA and push fields when displaying older history. Avoid inferring recovered publication from an old `no-changes` reason.
