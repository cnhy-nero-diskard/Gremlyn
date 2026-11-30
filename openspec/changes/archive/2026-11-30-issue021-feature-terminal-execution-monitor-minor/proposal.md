# Proposal

## Why

The terminal dashboard shows lifecycle rows and queue counts. During concurrent or long-running jobs, operators also need to see which sessions are working and inspect enough recent output to understand their activity. [Issue #21](https://github.com/cnhy-nero-diskard/Gremlyn/issues/21)

## What Changes

- Extend the existing terminal dashboard with a bounded read-only view of active jobs, attempts, and verified parent and child sessions.
- Show the recorded job stage separately from observed agent activity. Present runtime-reported model, identity, and freshness where available.
- Add a keyboard-selectable, bounded output peek with expand, collapse, and pause or resume follow. Expose gaps and unsupported output explicitly.
- Keep the current dashboard controls, health, and audio behavior usable across terminal sizes and supported presentation modes.

## Capabilities

### New Capabilities

### Modified Capabilities

- `terminal-operator-experience` gains active session visibility, evidence-backed progress, and a session output peek.

## Impact

- Terminal projection, controller, input, and renderer, with shared read-only access to durable attempt records, session observations, and recent activity.
- Builds on the existing dashboard and delegation observations from [#13](https://github.com/cnhy-nero-diskard/Gremlyn/issues/13) and [#15](https://github.com/cnhy-nero-diskard/Gremlyn/issues/15). It can ship independently of the publication outcome changes.
