## ADDED Requirements

### Requirement: No-changes completions are visible and neutral

The console SHALL show **No changes** in recent completions, job detail, and
attempt history with a distinct neutral treatment. Job detail SHALL show what
validation established, that publication was skipped, the safe agent summary
when available, and the independent GitHub reply outcome.

#### Scenario: A neutral completion appears among recent jobs

- **WHEN** the dashboard lists a no-changes job alongside successful and failed jobs
- **THEN** the no-changes job is identifiable from its visible label and neutral treatment

#### Scenario: The job completed without publication

- **WHEN** an operator opens a no-changes job
- **THEN** job detail shows the available summary, validation evidence, skipped publication, and GitHub reply status without offering a failure recovery action
