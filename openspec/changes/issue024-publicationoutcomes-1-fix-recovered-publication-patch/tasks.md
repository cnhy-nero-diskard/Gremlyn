# Tasks

## 1. Identify retained work

- [ ] 1.1 Find eligible retained commits through prior attempts of the same job, and cover valid provenance, cancellation after commit, an unrelated ahead commit, and workspace quarantine in the retry fixtures.
- [ ] 1.2 Make workspace preparation return the retained candidate and remote baseline without pushing, and verify in a real Git fixture that the remote and unproven local commits are unchanged during preparation.
- [ ] 1.3 Add nullable attempt fields for retained provenance and publication evidence, and verify persistence and reads from both migrated and newly created databases.

## 2. Publish and verify retained work

- [ ] 2.1 Route a clean retry through the normal publishing boundary using the retained SHA, and verify a real Git rejection followed by an explicit retry yields validated success, a single resolution commit on the remote, and a recorded source attempt and SHA.
- [ ] 2.2 Resolve the authoritative remote ref at publication and verify the retry behavior for stale PR SHA metadata, already-present commits, moved or deleted refs, and a closed or mismatched PR.
- [ ] 2.3 Record push intent and verified or unconfirmed publication, and exercise the lost acknowledgement and restart cases without attributing a second push or creating a duplicate commit.
- [ ] 2.4 Preserve validation and cancellation gates, and verify that failed validation and cancellation before push preserve the retained commit locally and leave the remote untouched. Cover fresh validated edits on top of the retained commit.

## 3. Surface publication and failure details

- [ ] 3.1 Carry bounded, redacted Git stderr and exit information to the local attempt detail for ordinary and recovery push failures, and verify a rejected push exposes its useful diagnostic without persisting or rendering fixture credentials.
- [ ] 3.2 Show verified recovery, already-present, and unconfirmed outcomes in the console and PR reply, and verify reply failures preserve the recorded publication result and no reply includes raw Git diagnostics.
- [ ] 3.3 Run the workspace, publication, orchestrator, and console regression suites together and verify the two-step recovery incident, including the persisted outcome and PR reply, using the same production entry point.
