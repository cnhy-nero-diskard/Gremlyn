# Design

## Context

`TerminalPresentation` refreshes a bounded read-only job projection through the anchored renderer. OpenCode already stores observed invocation identity, delegation trees, and gaps. The activity recorder writes bounded snapshots and can verify a primary stream's ownership. Child lifecycle observations currently provide status rather than transcripts.

## Goals / Non-Goals

- Keep the dashboard as the terminal surface for concurrent work.
- Keep session selection stable across refresh and resize and make uncertainty visible.
- Preserve the existing log, audio, and shutdown paths. Execution and quiescence decisions remain with the orchestrator.

## Decisions

### Project current attempts from shared evidence

Extend the terminal read model by querying only active attempts in the display window. Reuse the delegation observation store and freshness rules used by the web console. Correlate entries by job, attempt, invocation and verified session ID. Display a short stable session reference with collision handling, and use an attempt-scoped invocation label when that is all the executor can prove. Use source activity timestamps for activity when supported, with a distinct observation timestamp for freshness. Suppress live claims from prior attempts and stale or disconnected observations.

Show the job stage and elapsed time first. Use a stage counter only where recorded milestones define an ordered sequence for the actual path. Show a compact activity indicator or elapsed time for paths with skipped stages, re-entry, or insufficient evidence. Model and provider use runtime evidence with an explicit unavailable fallback.

### Read a bounded, session-scoped preview

Reuse bounded activity snapshots and safe session metadata. For the selected session, derive a monotonic cursor over attributable preview entries and place recent lines in a small bounded buffer. A collapsed peek needs no transcript read. Read at a bounded cadence even during high-output sessions, and cap per-refresh work before rendering. The pause state pins the retained cursor. If retention evicts the cursor during a pause, disclose the gap and make the remaining output available.

Show attributable primary updates using a fixed activity label alongside allowlisted tool labels and status events. Free-form narration can echo short confidential values or paraphrase private instructions, so the terminal represents it with a generic update notice. Show child lifecycle events and **Output unavailable** when the child has no safe output source.

Follow-up work on meaningful live narration should evaluate structured runtime messages with a documented privacy boundary. The terminal can display those messages once their source can protect confidential prompt content, including short values and paraphrases.

### Use the current terminal controller and input path

Keep one anchored display with bounded job and session windows and an overflow count. Shift the windows to keep the selected session and its next Tab target reachable. Use Tab to move selection, Enter to open or close the peek, and Space to toggle follow, with help visible alongside the existing sound controls. Keep the selected key stable across refreshes. When the session leaves the active set, clear its live state and select an available row without replaying the prior tail. On narrow layouts, favor the daemon/job status and selected session over expanding the peek beyond the display budget.

Use the current capability checks for ANSI, no-color, input availability and non-interactive modes. Preserve the renderer's coalescing and backpressure behavior and the input teardown path. A missing or unreadable preview can degrade to an unavailable pane without degrading the whole dashboard.

## Risks / Trade-offs

- Verified session identity may arrive after initial output. Surface the gap and only show blocks that can safely be attributed.
- Snapshot files can change while being read. Keep the last valid bounded snapshot for that same session, label stale or missing coverage, and retry at the normal cadence.
- A busy installation can exceed the screen budget. Keep all active jobs counted and disclose omitted rows.

## Migration Plan

Add primary session and stage rows first, then the attributable output peek, then the live child rows and limited-output handling. Continue using existing attempt and activity data and retain a limited display for records without session attribution.
