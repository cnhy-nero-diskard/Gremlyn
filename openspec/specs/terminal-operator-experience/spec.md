# terminal-operator-experience Specification

## Purpose

Defines a lightweight browser-independent terminal operator surface and optional Windows outcome audio that preserve structured logging, secret redaction and existing job/shutdown safety.

## Requirements

### Requirement: Presentation mode follows terminal capability and explicit intent

The daemon SHALL offer automatic, terminal, plain and JSON presentation modes while retaining the existing optional positional configuration path. Automatic mode SHALL use a compact terminal surface only with a usable interactive terminal outside CI; redirected output, CI, explicit no-interaction and unsupported terminals SHALL use non-interactive presentation without cursor controls. No-color settings SHALL suppress color without erasing status labels. Explicit JSON mode SHALL retain machine-readable structured logs and SHALL NOT emit dashboard controls or incidental sound by default.

#### Scenario: Interactive Windows launch

- **WHEN** the operator runs npm start in a supported interactive CMD or PowerShell terminal
- **THEN** a minimal legible operator surface appears without requiring an open browser

#### Scenario: Output is redirected or CI is detected

- **WHEN** the presentation stream is non-TTY or the launch is non-interactive
- **THEN** output contains no terminal cursor/color controls and operation continues in a non-interactive mode

#### Scenario: Existing config-path invocation

- **WHEN** the operator supplies a positional configuration path with presentation options
- **THEN** the same configuration file is loaded without interpreting an option as the path

### Requirement: Terminal health and jobs reflect observed state

The terminal SHALL show startup readiness/connection state, configured/enabled repository counts, latest observed poll and freshness, active/queued counts, a small bounded set of current active/queued lifecycle rows identifying repository, PR, stage and elapsed duration, and at most one most-recently-finished completion. Repository labels SHALL use the repository name unless two displayed repositories share a name, in which case `owner/name` SHALL disambiguate. Internal job ids and stage-identical outcome repetition SHALL NOT be rendered. Current-work overflow SHALL be summarized explicitly without counting terminal history, which SHALL remain available through the read-only detail logs rather than the dashboard. A newer completion SHALL supersede an older failure rather than re-surfacing stale rows. Health SHALL be derived from observations rather than optimistic readiness claims. Updates SHALL redraw only changed display content at a bounded cadence, adapt to terminal size, and avoid routine polling/log noise, excessive output or a full-screen application.

#### Scenario: Queue and lifecycle change

- **WHEN** committed jobs become queued, running, validating or terminal
- **THEN** counts and corresponding current rows update accurately with scan-friendly textual states and durations

#### Scenario: Poll becomes stale

- **WHEN** the latest successful poll is older than the configured freshness allowance
- **THEN** the surface indicates stale/unknown health rather than reporting all connections healthy

#### Scenario: Terminal is narrow or resized

- **WHEN** the terminal cannot fit all configured rows/columns or changes size
- **THEN** the surface truncates/wraps safely with current-work overflow information and remains usable without repeated full-screen clears

#### Scenario: Idle daemon with extensive history

- **WHEN** no active or queued jobs exist but many completions are stored
- **THEN** the surface shows an idle waiting line and at most one latest completion, with no historical rows and no history counted as overflow

#### Scenario: Current-work overflow

- **WHEN** active/queued jobs exceed the bounded row set
- **THEN** the surface labels the omitted current-work count clearly and does not include terminal history in that count

#### Scenario: Colliding repository names

- **WHEN** two displayed repositories share a repository name
- **THEN** `owner/name` disambiguates the colliding rows while unique names stay short

#### Scenario: Stale failure superseded by success

- **WHEN** a newer job finishes successfully after an older job failed
- **THEN** the surface's single latest completion is the newer outcome and does not re-highlight the older failure

### Requirement: Human presentation preserves detailed logs and safe diagnostics

Redacted structured operational logs SHALL continue to be available independently of terminal rendering. The operator SHALL have a documented browser-independent way to inspect detailed logs. JSON mode SHALL preserve the existing structured stream pathway; plain mode SHALL provide bounded readable transition/diagnostic lines without repetitive unchanged polls. Startup/preflight failures SHALL show a safe cause, next action and nonzero failure outcome even before the dashboard/logger is ready. Untrusted dynamic output SHALL NOT inject terminal controls or expose known credentials.

#### Scenario: Dashboard replaces noisy JSON presentation

- **WHEN** terminal mode is active and routine log entries are recorded
- **THEN** detailed redacted entries remain available without each one disrupting the compact dashboard

#### Scenario: Startup fails before steady-state presentation

- **WHEN** configuration, credentials, GitHub identity, ownership or agent version preflight fails
- **THEN** the terminal shows an actionable redacted error, preserves the failure exit code and does not leave ownership or terminal state stranded

#### Scenario: Dynamic label contains terminal escapes

- **WHEN** a repository/diagnostic string contains escape or control characters
- **THEN** those characters cannot execute terminal control sequences or produce an incidental audible cue

### Requirement: Audio is opt-in and independent of browser focus

The daemon SHALL offer sound enablement and explicit mute with default sound disabled. Supported Windows playback SHALL use distinguishable success/failure cues through a bounded local OS-level mechanism without needing a browser or relying solely on BEL. Unavailable or muted audio, helper failure and playback timeout SHALL be handled without blocking jobs, changing results or repeatedly flooding diagnostics. Non-interactive modes SHALL remain silent unless audio is explicitly enabled; no setting SHALL claim audibility is proven solely by a successful helper return.

#### Scenario: Sound is disabled

- **WHEN** a job succeeds or fails with default sound settings
- **THEN** its visual/log outcome updates without invoking audio

#### Scenario: Sound-enabled launch has no browser

- **WHEN** actual success and failure transitions occur with Windows sound enabled and usable audio
- **THEN** distinguishable local cues are requested without any browser being open

#### Scenario: Audio helper or device is unavailable

- **WHEN** playback cannot complete or no audible output is available
- **THEN** processing and job outcomes are unchanged and safe limited diagnostics identify unavailable playback where detectable

### Requirement: Audio consumes committed terminal transitions without replay

Only newly observed committed job success/failure transitions during the current daemon run SHALL request outcome audio, at most once per transition. Agent exits, polling/log events, validation subprocesses, duplicate observations and internal invocation retries SHALL NOT request cues. Startup SHALL establish a history baseline; cancelled/interrupted outcomes SHALL be silent. Muted/disabled observations SHALL be consumed without later replay. A subsequent explicit job retry reaching a new terminal transition SHALL be eligible for its own cue, without replaying earlier attempts.

#### Scenario: Agent succeeds but validation fails

- **WHEN** an agent exits successfully and the job later fails validation
- **THEN** only the committed job failure is eligible for one failure cue and no success cue is requested

#### Scenario: Duplicate observation of success

- **WHEN** the same committed terminal transition is observed repeatedly
- **THEN** it requests no more than one playback during the daemon run

#### Scenario: Restart or unmute sees old outcomes

- **WHEN** the daemon starts with prior terminal history or sound is re-enabled after muted completions
- **THEN** those historical/consumed transitions are not replayed

#### Scenario: Explicit retry reaches another terminal result

- **WHEN** an operator retries a failed job and the new attempt later succeeds
- **THEN** the new committed terminal transition is eligible for one success cue distinct from the earlier failure

### Requirement: Presentation and audio are observational and shut down cleanly

Rendering, log inspection and sound SHALL NOT mutate job outcomes, delegate work, change isolation/redaction, or authorize publication. Rendering/audio failures SHALL degrade presentation safely while job processing continues. Resize/input listeners, display timers, log handles and audio helpers SHALL be disposed on startup failure and graceful shutdown without preventing store closure, lock release or repeated-stop escalation. Existing Ctrl+C behavior SHALL remain intact.

#### Scenario: Renderer fails during processing

- **WHEN** the terminal cannot accept refresh output
- **THEN** the daemon falls back to safe non-interactive diagnostics without failing the observed job

#### Scenario: Shutdown races with playback or resize

- **WHEN** the daemon is stopped with an audio helper or display update pending
- **THEN** presentation resources are released, terminal state is restored where possible and existing shutdown/ownership semantics still complete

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
