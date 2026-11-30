## ADDED Requirements

### Requirement: Terminal presents neutral completions without a cue

The terminal SHALL count `no-changes` as a completed job and label it **No
changes** in the latest completion and human-readable completion reporting.
The outcome SHALL be silent even when success and failure audio is enabled.

#### Scenario: A neutral completion follows a failed job

- **WHEN** the latest job reaches `no-changes` after an earlier job failed
- **THEN** the latest completion shows **No changes**, excludes the job from active and queued work, and requests neither outcome cue

#### Scenario: Plain human presentation is selected

- **WHEN** a clean validated job completes outside interactive terminal mode
- **THEN** human-readable completion output identifies **No changes** without cursor controls
