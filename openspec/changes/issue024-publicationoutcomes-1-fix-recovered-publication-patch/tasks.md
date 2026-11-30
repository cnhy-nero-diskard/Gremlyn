# Tasks

## 1. Identify retained work

- [ ] 1.1 Admit only the exact latest eligible local tip in a same-job durable lineage, carrying source, validation, and push evidence; cover baseline/ancestry admission, a changed remote at preparation, unexplained ahead commits, quarantine, cancellation, and rejected agent-created/reset/replacement commits.
- [ ] 1.2 Make workspace preparation return the full lineage tip and observed remote SHA without pushing; in real Git, verify the remote is unchanged and changed/unrelated remote history fails closed without discarding local work.
- [ ] 1.3 Persist transition intent before local recovery changes, then exact result tip, validation state, and push state; verify restart reconciliation between recovery-commit creation and push-intent persistence plus migration and reads from old/new databases.
- [ ] 1.4 Protect every unpublished lineage SHA, including the original retained commit and newer recovery tips, from age-based reclamation until the latest intended tip is verified published or explicitly disposed; cover linked worktrees and fallback clones.

## 2. Publish and verify retained work

- [ ] 2.1 Route a clean retry through the normal publishing boundary using the latest retained tip, and verify a real Git rejection followed by an explicit retry yields validated success, no duplicate resolution commit, and recorded source lineage.
- [ ] 2.2 Separate retained-SHA reachability, exact intended-tip reachability, authoritative remote tip, and validation of the exact current tree; cover clean descendant reconciliation/revalidation, a descendant that reverts the fix and fails current validation, and fresh edits on R when R is already reachable remotely (which must still reconcile and publish).
- [ ] 2.3 Resolve the authoritative ref at publication and verify stale PR metadata, exact intended-tip presence, moved/deleted refs, and closed/mismatched PR. Cover moved-head reconciliation only when publishable work exists and preserve all retained lineage without force-pushing.
- [ ] 2.4 Add a real-Git three-attempt case: attempt one retains R after push rejection; attempt two merges the moved remote into M then has its push fail, is cancelled, or is interrupted before confirmed publication; attempt three explicitly recovers exact M, revalidates it, preserves R in history, and stays within the recovery bound. Also restart after creating M but before persisting push intent, reconciling only through the durable transition intent.
- [ ] 2.5 Record push intent and verified or unconfirmed publication, and exercise lost acknowledgement/restart cases without a duplicate push or commit.
- [ ] 2.6 Cover phase-specific guards: ordinary new edits commit then push the recorded exact SHA; clean no-op with a moved remote never enters push recovery and either refreshes/revalidates or records a non-publishing safety disposition; post-commit HEAD drift blocks push. Recheck PR/remote/cancellation at commit, push, recovery, and no-push boundaries.
- [ ] 2.7 Preserve validation and cancellation gates; failed validation or cancellation before push leaves retained work local and remote untouched.

## 3. Surface publication and failure details

- [ ] 3.1 Carry bounded, redacted Git stderr and exit information to the local attempt detail for ordinary and recovery push failures, and verify a rejected push exposes its useful diagnostic without persisting or rendering fixture credentials.
- [ ] 3.2 Show verified recovery, exact-intended-tip-already-present, and unconfirmed outcomes separately in the console and PR reply; an older retained ancestor alone must not render as current success. Verify reply failures preserve the recorded publication result and no reply includes raw Git diagnostics.
- [ ] 3.3 Run the workspace, publication, orchestrator, and console regression suites together; cover agent-created commits, resets, validation-side HEAD movement, retained-tip replacement, a reverted-fix descendant rejected by current validation, fresh edits when R is already remote, three-attempt lineage recovery/restart, post-commit drift, and clean no-op moved-head disposition; verify persisted outcomes and replies through the production entry point.
