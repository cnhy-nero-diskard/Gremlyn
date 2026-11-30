## ADDED Requirements

### Requirement: Neutral completion does not waive retained-publication protection

A terminal `no-changes` status SHALL make a workspace eligible for reclamation
only when all ordinary reclamation conditions hold and there is no eligible
retained commit with failed or unconfirmed publication evidence. A neutral status
SHALL NOT discard or weaken the prerequisite retained-commit protection. If
publication evidence cannot be determined, the workspace SHALL be retained.

#### Scenario: Neutral workspace without retained work is reclaimed

- **WHEN** a `no-changes` job has no eligible retained commit and its clean workspace is inactive beyond the configured minimum age
- **THEN** it remains eligible for ordinary reclamation

#### Scenario: Neutral row does not remove an unpublished retained commit

- **WHEN** a terminal `no-changes` row shares a workspace with eligible retained work whose publication is unverified
- **THEN** reclamation retains the workspace and local commit until verified publication or explicit audited operator disposal
