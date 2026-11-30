## ADDED Requirements

### Requirement: Terminal monitors attributable execution sessions

The interactive terminal SHALL group active attempts by repository and pull
request and show observed parent and child sessions under the appropriate
attempt and invocation. Session rows SHALL show a short stable identifier,
runtime-observed agent and provider/model when available, session state, elapsed
time, and last observed activity. Unavailable identity, timing, or delegation
evidence SHALL be labeled explicitly.

#### Scenario: Parallel attempts and child sessions are active

- **WHEN** two jobs run concurrently and one has two attributed live children
- **THEN** both jobs are distinguishable by repository, PR, and attempt, and each child is shown under its verified parent while active

#### Scenario: Configured identity has no runtime evidence

- **WHEN** the executor provides no verified session identity, model, or child coverage
- **THEN** the attempt and recorded stage remain visible, with unavailable session fields or delegation shown explicitly

#### Scenario: Session attempts roll over

- **WHEN** a session finishes, an invocation is replaced, a job is retried, or the daemon restarts
- **THEN** its obsolete session does not appear as live or supply data for a different session

#### Scenario: A session becomes idle or finishes

- **WHEN** runtime evidence identifies a queued, running, idle, completed, failed, cancelled, or unknown session state
- **THEN** the row represents the supported state explicitly and treats a cancellation request as distinct from a confirmed terminal result

### Requirement: Terminal progress uses observed stage and activity

The terminal SHALL show the recorded Gremlyn lifecycle stage separately from
observable agent activity and telemetry freshness. A stage counter SHALL use
only a known ordered workflow. When progress cannot be counted, the terminal
SHALL show stage and elapsed time, with an activity indicator when appropriate.
It SHALL distinguish stale observations, no recent activity, and unavailable
telemetry from known completion.

#### Scenario: Job stage and agent activity diverge

- **WHEN** the agent is running a test tool during the job's agent stage
- **THEN** the job stage stays at agent execution and the session shows the observed tool activity separately

#### Scenario: Agent output slows or telemetry disconnects

- **WHEN** no recent activity is observed or a telemetry source loses coverage
- **THEN** the display identifies the observable condition without implying a confirmed stall or completion from silence, tool count, output length, or elapsed time

### Requirement: Terminal offers a bounded session output peek

The interactive terminal SHALL let operators select a session, open or close
its peek, and pause or resume follow. The peek SHALL show recent safe agent
text, tool actions, or status events when attributable to that session. It
SHALL preserve ordering and attribution, disclose gaps and truncation, and
bound retained events, rendered lines, and line width. It SHALL exclude private
prompts, credentials, raw tool payloads, and terminal control characters.

#### Scenario: Operator pauses one active session's output

- **WHEN** the operator selects an active session, opens the peek, and pauses follow while other sessions continue
- **THEN** the paused position stays stable within available bounds, the job keeps running, and resuming follows new output for the selected session

#### Scenario: Child state is known while child output is unavailable

- **WHEN** the selected child has verified lifecycle observations but no attributable output source
- **THEN** the terminal shows the child's observed status and labels its output unavailable without using the parent's transcript

#### Scenario: Output is mixed, truncated, or lost during reconnection

- **WHEN** the session source drops events, the bounded buffer evicts data, or a reader reconnects
- **THEN** the peek retains safe in-order content for the selected session, exposes missing coverage, and resumes from verified evidence without duplicating content

### Requirement: Terminal monitoring degrades safely

The monitor SHALL use the existing dashboard and preserve its health, sound
and shutdown behavior. It SHALL adapt its visible rows and controls to terminal
size and capabilities. Log and job processing SHALL continue independently of
monitor health, render throughput, or input availability.

#### Scenario: Resize and non-interactive presentation

- **WHEN** a Windows CMD or PowerShell terminal resizes, no-color is set, or output is redirected
- **THEN** the surface respects size and color settings, and non-interactive output contains no monitor cursor controls

#### Scenario: A slow renderer or missing telemetry source

- **WHEN** local rendering experiences backpressure or an observation source fails
- **THEN** terminal monitoring bounds its work or degrades safely while execution, scheduling, validation, publication, and structured logging continue
