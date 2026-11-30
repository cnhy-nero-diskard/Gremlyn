# Tasks

## 1. Define and persist the outcome

- [ ] 1.1 Add the terminal `no-changes` status and attempt outcome, and verify atomic completion time and timeline recording, historical failure rows, and restart behavior.
- [ ] 1.2 Separate publication eligibility failures from clean successful completion, and verify a clean passing run makes no commit or push only when prepared-HEAD provenance is intact and no eligible retained commit exists. Cover agent-created/reset/validation-side HEAD movement, clean runs with execution, validation, workspace, or PR/head failures, and cancellation.
- [ ] 1.3 Verify recovered work still routes to publication or confirmed recovery success through the prerequisite's evidence, including a no-new-edits retry, and verify a commit attempt that unexpectedly produces no commit is re-evaluated safely.

## 2. Report and display neutral completion

- [ ] 2.1 Build the neutral GitHub reply and optional safe final agent summary, and verify a passing rerun summary, missing summary, redaction, neutral reaction, and separate failed reply status for the same terminal outcome.
- [ ] 2.2 Update dashboard, job detail, attempt history, actions and SSE consumers, and verify the **No changes** label, skipped publication, reply status and absence of failure retry controls.
- [ ] 2.3 Include neutral jobs in the terminal's completion views and exclude them from active work, and verify plain and interactive display and silence alongside the existing success and failure cues.
- [ ] 2.4 Cover neutral rows in workspace reclamation and update the documented statuses: a no-changes terminal row remains reclaimable when ordinary eligibility holds, but MUST NOT override the prerequisite change's guard for any eligible unpublished or unconfirmed retained commit. Verify both outcomes with real-Git retained workspaces, including a retry that succeeds after the workspace has aged past the reclamation threshold.

## 3. Check the full lifecycle

- [ ] 3.1 Exercise the production no-edit path from agent result through validation, completion reply, status stream and restart alongside a real failure and a recovered publication, verifying each result remains distinct.
