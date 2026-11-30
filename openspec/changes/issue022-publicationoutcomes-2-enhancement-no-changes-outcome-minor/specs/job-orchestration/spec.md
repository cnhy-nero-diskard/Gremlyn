## MODIFIED Requirements

### Requirement: Explicit lifecycle states

A job SHALL occupy exactly one status at a time, drawn from a defined set that
distinguishes at minimum: queued, preparing workspace, running agent, validating,
publishing, reporting, succeeded, no changes, failed, cancelled, and interrupted.

Every status transition SHALL be persisted with its timestamp, so that a job's
timeline is reconstructable after the fact. The outcome of a no-changes attempt
SHALL be persisted as `no-changes` on the attempt and job as a terminal
completion.

#### Scenario: Timeline is reconstructable

- **WHEN** an operator inspects a completed job
- **THEN** the ordered sequence of statuses the job passed through, with the time
  of each transition, is available

#### Scenario: Failure records its stage

- **WHEN** a job fails
- **THEN** the persisted record names the status the job was in when it failed

#### Scenario: A neutral completion survives restart

- **WHEN** the daemon restarts with a recorded `no-changes` job
- **THEN** the job and its attempt retain their terminal outcome and completion time without interruption handling, automatic re-execution, or failure retry controls

#### Scenario: Earlier failure history is retained

- **WHEN** a database contains historical failures with the `no-changes` reason
- **THEN** those attempts retain their recorded outcome
