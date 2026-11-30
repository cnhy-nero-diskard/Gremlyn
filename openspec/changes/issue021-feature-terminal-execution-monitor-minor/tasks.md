# Tasks

## 1. Primary sessions and workflow stage

- [x] 1.1 Extend the terminal projection with bounded active-attempt queries and verified primary session data, and verify two concurrent jobs, attempt attribution, timing, runtime-reported model and explicit unknown identity.
- [x] 1.2 Render the recorded lifecycle stage, separate observed activity, and elapsed fallback within the existing row budget. Verify stage evidence, overflow, staleness, and reconnect or retry behavior in projection and renderer tests.

## 2. Selectable output peek

- [x] 2.1 Read only bounded attribution-checked preview data for the selected session, and verify event ordering, missing or partially written snapshots, truncation, credential and prompt exclusion, and removal of dynamic terminal controls.
- [x] 2.2 Extend the existing terminal input path for selection, peek, and follow, and verify keyboard behavior, pause eviction, resize, narrow-layout clipping, fallback when input is unavailable, and retained sound controls.
- [x] 2.3 Exercise sustained high-volume output and blocked terminal writes to verify bounded retention and refresh work while job completion, logging, and shutdown continue.

## 3. Live children and presentation compatibility

- [ ] 3.1 Project the existing live child observations under their verified invocation, and verify concurrent children, unavailable or stale observations, and strict session separation during cancel, retry and restart.
- [ ] 3.2 Show only independently attributable child output when available, and verify the unavailable message and safe lifecycle preview for a real child without a transcript source.
- [ ] 3.3 Update terminal help with controls and telemetry limitations, and verify interactive Windows CMD and PowerShell, narrow or resized windows, no-color, redirected output and CI modes using the existing terminal test seams and a documented Windows smoke check.
