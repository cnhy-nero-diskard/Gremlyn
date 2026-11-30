# Design

## Context

The publication policy currently tests `inspection.modified` before workspace and validation results. A single `no-changes` block therefore covers both clean successful runs and some clean failures. Recent jobs, startup interruption, retry eligibility, the terminal, and SSE each consume job status.

## Goals / Non-Goals

- Give an independently checked no-op a durable terminal outcome.
- Use the publication evidence from the first change in `publicationOutcomes` before classifying a clean tree.
- Preserve historical attempt records, including the earlier meaning of a `no-changes` failure reason.

## Decisions

### Classify a no-op after checking the run

Check execution, cancellation, inspection, validation and applicable PR/head facts before selecting the terminal result. Test for pending retained publication and recorded verified publication before treating a clean tree as a no-op. Route a clean passing run through a typed no-op result. Use final workspace evidence so a stale inspection or an empty commit result cannot silently turn a failure into a no-op.

### Use the same status vocabulary across consumers

Add `no-changes` to the job lifecycle and the attempt outcome union. Persist the terminal status, end time, and status event through the same atomic store path as other completions. Reuse the shared terminal-status vocabulary in startup interruption, dashboard filtering, SSE, terminal projection and workspace reclamation where practical. Keep the existing failure retry eligibility. Give the neutral state no failure affordance and no outcome chime. Clear the in-progress reaction for a neutral outcome without applying a failure reaction.

### Report completion and reply delivery independently

Add a neutral report payload that shows validation and optional, bounded final agent summary. Extract a provider-supported final message or explicit summary when available. Omit arbitrary transcript text, reasoning, prompts, and raw tool output. Apply redaction before persisting the summary and rendering it locally or on GitHub. A missing summary still permits a report based on recorded facts.

Keep the normal reporting phase, then write the neutral completion with the actual report status. Store and show failed delivery separately. Use existing history, status and attempt projections for the label and publication evidence.

## Risks / Trade-offs

- A hard-coded status predicate can leave neutral jobs active or recover them as interrupted. Verify startup, recent activity, streaming, reclamation and retry behavior with the new status.
- A model may emit text that resembles a final summary. Use a recognized final-message boundary and omit untrusted or unavailable summary data.
- New daemon output can contain a new terminal status. Document the additive status for structured-log and local projection consumers.

## Migration Plan

Deploy the status producer and readers together. Existing status columns can store the new value. Existing failure rows keep their original status and reason. Any new stored summary is nullable for older attempts.
