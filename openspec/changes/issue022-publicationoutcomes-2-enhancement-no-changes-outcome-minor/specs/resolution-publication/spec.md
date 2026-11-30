## ADDED Requirements

### Requirement: A validated no-op has a neutral outcome

The system SHALL record `no-changes` only after normal agent completion, safe and
clean workspace inspection, successful validation and applicable PR/head checks,
intact prepared-HEAD and inspected-snapshot provenance, and no eligible retained
commit or other publication. It SHALL evaluate failures and cancellation first,
SHALL NOT infer a no-op from cleanliness alone, and SHALL create no commit or push.

#### Scenario: Clean investigation passes validation

- **WHEN** the agent completes an investigation with no edits, the worktree and PR checks pass, and all configured validation passes
- **THEN** the attempt records **No changes** with no commit or push

#### Scenario: A clean tree has unexpected local HEAD movement

- **WHEN** the worktree is clean but local HEAD differs from the prepared SHA without an explicitly supported and validated transition
- **THEN** the attempt fails with a provenance reason instead of recording **No changes**

#### Scenario: A clean run fails validation or a safety check

- **WHEN** a clean run fails agent execution, configured validation, workspace inspection, or an applicable PR or head check
- **THEN** the attempt is recorded as failed at the applicable stage with the specific cause

#### Scenario: A clean retry publishes retained work

- **WHEN** a retry passes its checks and records verified publication of a retained commit
- **THEN** it records successful publication and includes the retained commit in its result

#### Scenario: A clean run is cancelled

- **WHEN** the attempt observes cancellation before committing a terminal result
- **THEN** it retains the existing cancellation semantics

### Requirement: No-changes reporting describes the investigation

The GitHub reply for `no-changes` SHALL describe the neutral completion and
the validation result. It SHALL include a concise, safe agent summary when one
is available. The system SHALL record reply delivery separately from the
resolution outcome.

#### Scenario: A rerun explains a transient CI failure

- **WHEN** the clean investigation leaves a safe summary explaining that a rerun passed
- **THEN** the reply includes the summary and says that no commit was created or pushed

#### Scenario: No safe summary is available

- **WHEN** the agent offers no safe summary
- **THEN** the reply uses the recorded completion and validation facts

#### Scenario: GitHub rejects the neutral reply

- **WHEN** a no-changes attempt cannot deliver its GitHub reply
- **THEN** the `no-changes` outcome and report failure are independently visible
