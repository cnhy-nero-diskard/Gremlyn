import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { createRedactor, type Redactor } from "../log/redact.js";
import { redactCredentials } from "../agent/activity.js";
import { parseDelegationIdentity } from "../agent/delegation-observation.js";
import {
  isDelegationNodeStale,
  projectDelegationState,
  readDelegationChildren,
  readDelegationSession,
  type DelegationInvocationCoverage,
  type DelegationObservationNode,
  type DelegationProjectedState,
} from "../store/delegation-observations.js";
import type { OpenCodeInvocationRow } from "../store/jobs.js";

/**
 * Safe read-only terminal projections (design D3, task 3.1).
 *
 * The terminal surface must be useful without a browser while never becoming a
 * second write path or a way to smuggle untrusted text onto the operator's
 * console. This module narrows SQLite to operational columns and verified
 * observational evidence without selecting prompts, review context or profiles.
 *
 * Every dynamic string is redacted against the configured secrets and then
 * sanitized (control/ANSI/OSC stripped, ASCII fallback) before it leaves this
 * module, so the renderer can print it verbatim. All statements are SELECT-only;
 * nothing here mutates job, queue or repository state.
 *
 * The projected surface is deliberately small: bounded current work plus at
 * most one most recent completion. Full history remains in the durable logs.
 */

/** Observed connection health, derived only from polling observations. */
export type TerminalConnection = "unknown" | "healthy" | "stale" | "failed";

/** Lifecycle lane a projected row belongs to. */
export type TerminalLane = "active" | "queued" | "recent";

/** One bounded lifecycle row for the operator surface. */
export interface TerminalJobRow {
  /** Durable job id, kept for correlation/tests; never rendered. */
  id: number;
  /** Display label: the bare repository name, or `owner/name` when names collide. */
  repository: string;
  pr: number;
  /** The job's current lifecycle stage (`queued`, `running`, `succeeded`, ...). */
  stage: string;
  /** Whole seconds since the row's start reference; always a non-negative integer. */
  elapsedSec: number;
  /** Whole seconds since a terminal job finished, or null for current work. */
  completionAgeSec: number | null;
  /** The latest attempt's recorded outcome, or null when none is recorded. */
  outcome: string | null;
  /** Which lane the row was drawn from. */
  lane: TerminalLane;
  attempt?: number;
  stageStep?: number;
  primary?: TerminalSession;
  children?: TerminalSession[];
  childOverflow?: number;
  delegation?: "available" | "limited" | "unavailable";
}

export interface TerminalSession {
  key: string;
  reference: string;
  jobId: number;
  attemptId: number;
  invocationOrdinal: number | null;
  sessionId: string | null;
  role: "parent" | "child";
  agent: string | null;
  model: string | null;
  state: DelegationProjectedState | "queued";
  elapsedSec: number | null;
  activityAgeSec: number | null;
  activityLabel: string | null;
  observationAgeSec: number | null;
  telemetry: "fresh" | "stale" | "unavailable";
  cancellationRequested: boolean;
}

/** A complete, bounded, observational terminal snapshot. */
export interface TerminalSnapshot {
  /** Caller-supplied bootstrap readiness label (e.g. `starting`, `ready`). */
  readiness: string;
  connection: TerminalConnection;
  /** Total configured repositories, across all enabled states. */
  configured: number;
  /** Configured repositories that are currently enabled. */
  enabled: number;
  /** ISO timestamp of the last successful poll, or null when none is observed. */
  lastPollAt: string | null;
  /** Age of the last successful poll in whole seconds, or null. */
  pollAgeSec: number | null;
  /** Full-database count of active jobs (`preparing`..`reporting`). */
  activeCount: number;
  /** Full-database count of queued jobs. */
  queuedCount: number;
  /** Full-database count of terminal jobs; retained for context, not listed. */
  recentCount: number;
  /**
   * Bounded current work only: active rows first, then queued, at most
   * `rowLimit`. Historical completions are never listed here.
   */
  rows: TerminalJobRow[];
  /**
   * At most the single most recently finished terminal job, ordered by finish
   * time so a newer success naturally supersedes a stale failure, or null.
   */
  latestCompletion: TerminalJobRow | null;
  /**
   * Current active/queued jobs omitted from `rows`, so a live backlog is never
   * silently hidden. It never counts terminal history.
   */
  overflow: number;
}

/** A successful/failed polling observation, supplied by the daemon bootstrap. */
export interface TerminalPollObservation {
  /** Epoch milliseconds of the most recent successful poll, or null. */
  lastSuccessAt: number | null;
  /** Whether the most recent poll attempt failed. */
  failed: boolean;
}

export interface TerminalSnapshotOptions {
  /** Reference clock in epoch milliseconds; defaults to `Date.now()`. */
  now?: number;
  /** Configured poll interval, used to judge freshness. */
  pollIntervalSec: number;
  /** Bootstrap readiness label shown alongside connection health. */
  readiness: string;
  /** Observed polling evidence. Absent observation never reads as healthy. */
  pollObservation?: TerminalPollObservation;
  /** Known secret values to redact before sanitizing display strings. */
  secrets: readonly string[];
  /** Maximum number of job rows to project. Defaults to {@link DEFAULT_TERMINAL_ROW_LIMIT}. */
  rowLimit?: number;
  /** Runtime configuration ids; omit only when projecting the entire durable registry. */
  configuredRepositoryIds?: readonly number[];
  activity?: ReadonlyMap<number, TerminalActivity>;
  selectedSession?: Pick<
    TerminalSession,
    "role" | "jobId" | "attemptId" | "invocationOrdinal" | "sessionId"
  >;
}

export interface TerminalActivity {
  sessionId: string;
  invocationOrdinal: number;
  at: string;
  label: string;
}

/** Default bound applied to a single projected label. */
export const DEFAULT_TERMINAL_TEXT_LENGTH = 200;
/** Default bound on the current active/queued rows a snapshot carries. */
export const DEFAULT_TERMINAL_ROW_LIMIT = 8;
const TERMINAL_CHILD_LIMIT = 4;
/** Hard ceiling for a caller-supplied row limit. */
export const MAX_TERMINAL_ROW_LIMIT = 500;

/** Active lifecycle stages, ordered only as a set for counting and lane selection. */
const WORKFLOW_STAGES = ["preparing", "running", "validating", "publishing", "reporting"];
const ACTIVE_STATUS_SQL = `('${WORKFLOW_STAGES.join("', '")}')`;
const ACTIVE_LANE_SQL = `jobs.status IN ${ACTIVE_STATUS_SQL}`;
/** Terminal lifecycle stages. */
const TERMINAL_STATUS_SQL = "('succeeded', 'failed', 'cancelled', 'interrupted')";

/*
 * Escape-sequence grammars. Applied before whitespace/ASCII normalization so an
 * OSC hyperlink or CSI cursor command is removed whole rather than leaking its
 * payload as text. Matching literal control characters is the point of these
 * patterns.
 */
/* eslint-disable no-control-regex */
const OSC_SEQUENCE = /(?:\u001b\]|\u009d)[^\u0007\u001b\u009c]*(?:\u0007|\u001b\\|\u009c|$)/g;
const STRING_SEQUENCE =
  /(?:\u001b[PX^_]|[\u0090\u0098\u009e\u009f])[^\u001b\u009c]*(?:\u001b\\|\u009c|$)/g;
const CSI_SEQUENCE = /(?:\u001b\[|\u009b)[0-?]*[ -/]*(?:[@-~]|$)/g;
const SINGLE_ESCAPE = /\u001b[@-Z\\-_]/g;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/g;
const NON_ASCII = /[^\u0020-\u007e]/g;
/* eslint-enable no-control-regex */

/**
 * Sanitize untrusted text for single-line terminal display and bound its length.
 *
 * ANSI CSI, OSC (including hyperlink payloads) and lone escape sequences are
 * removed; remaining C0/C1 controls become spaces; every non-ASCII code point is
 * replaced with `?` as an ASCII fallback; whitespace runs collapse and the
 * result is trimmed. The returned string is never longer than `maxLength` and
 * contains only printable ASCII, so a renderer can emit it without re-checking.
 */
export function sanitizeTerminalText(
  text: string,
  maxLength: number = DEFAULT_TERMINAL_TEXT_LENGTH,
): string {
  const bound =
    Number.isFinite(maxLength) && maxLength >= 0
      ? Math.trunc(maxLength)
      : DEFAULT_TERMINAL_TEXT_LENGTH;
  let out = String(text);
  out = out.replace(OSC_SEQUENCE, "");
  out = out.replace(STRING_SEQUENCE, "");
  out = out.replace(CSI_SEQUENCE, "");
  out = out.replace(SINGLE_ESCAPE, "");
  out = out.replace(CONTROL_CHARACTERS, " ");
  out = out.replace(NON_ASCII, "?");
  out = out.replace(/\s+/g, " ").trim();
  return out.length > bound ? out.slice(0, bound) : out;
}

/** Clamp a caller-supplied row limit into a bounded, usable integer. */
function boundedRowLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_TERMINAL_ROW_LIMIT;
  return Math.max(1, Math.min(MAX_TERMINAL_ROW_LIMIT, Math.trunc(limit)));
}

/** Parse an ISO timestamp, returning null for absent or unparseable values. */
function parseTimestamp(value: string | null | undefined): number | null {
  if (typeof value !== "string" || value.length === 0) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Resolve a finite reference clock, falling back to the wall clock. */
function resolveNow(now: number | undefined): number {
  return typeof now === "number" && Number.isFinite(now) ? now : Date.now();
}

/**
 * Derive connection health strictly from observed polling. Healthy requires an
 * explicit, fresh successful observation: startup with no evidence stays
 * `unknown`, and a failed latest attempt is reported as `failed` rather than
 * optimistically healthy.
 */
function deriveConnection(
  observation: TerminalPollObservation | undefined,
  pollIntervalSec: number,
  nowMs: number,
): { connection: TerminalConnection; lastPollAt: string | null; pollAgeSec: number | null } {
  if (observation === undefined) {
    return { connection: "unknown", lastPollAt: null, pollAgeSec: null };
  }
  const lastSuccess = observation.lastSuccessAt;
  const hasSuccess =
    typeof lastSuccess === "number" &&
    Number.isFinite(lastSuccess) &&
    Math.abs(lastSuccess) <= 8.64e15;
  const lastPollAt = hasSuccess ? new Date(lastSuccess).toISOString() : null;
  const pollAgeSec = hasSuccess ? Math.max(0, Math.floor((nowMs - lastSuccess) / 1000)) : null;
  if (observation.failed) {
    return { connection: "failed", lastPollAt, pollAgeSec };
  }
  if (!hasSuccess) {
    return { connection: "unknown", lastPollAt: null, pollAgeSec: null };
  }
  const intervalSec =
    typeof pollIntervalSec === "number" && Number.isFinite(pollIntervalSec)
      ? Math.max(0, pollIntervalSec)
      : 0;
  const ageMs = Math.max(0, nowMs - lastSuccess);
  return {
    // Leave room for the next normally scheduled request to complete. A poll
    // that is merely a few seconds late is not evidence of a lost connection.
    connection: ageMs <= intervalSec * 2_000 ? "healthy" : "stale",
    lastPollAt,
    pollAgeSec,
  };
}

/**
 * Compute a row's elapsed duration. The start reference prefers the latest
 * attempt's `started_at` (so a retry measures the new attempt), then the most
 * recent `queued` status event (so a requeued job measures from requeue), then
 * the job's `created_at`. Terminal jobs measure to `finished_at`; live jobs
 * measure to the reference clock. Unparseable references never yield NaN.
 */
function elapsedSeconds(
  row: Pick<
    JobLaneRow,
    "attempt_started_at" | "queued_at" | "created_at" | "finished_at" | "stage"
  >,
  nowMs: number,
): number {
  const startCandidates = [row.attempt_started_at, row.queued_at, row.created_at];
  let startMs: number | null = null;
  for (const candidate of startCandidates) {
    const parsed = parseTimestamp(candidate);
    if (parsed !== null) {
      startMs = parsed;
      break;
    }
  }
  if (startMs === null) return 0;
  const finishedMs = parseTimestamp(row.finished_at);
  const endMs = finishedMs ?? nowMs;
  if (!Number.isFinite(endMs)) return 0;
  return Math.max(0, Math.floor((endMs - startMs) / 1000));
}

/** One raw lane row as selected from the whitelisted columns. */
interface JobLaneRow {
  id: number;
  pr_number: number;
  stage: string;
  created_at: string | null;
  finished_at: string | null;
  owner: string;
  name: string;
  attempt_started_at: string | null;
  attempt_outcome: string | null;
  queued_at: string | null;
  current_attempt?: number;
  current_attempt_id?: number | null;
}

/**
 * The shared lane projection. `whereClause` and `orderDirection` come from
 * module constants, and cursor values are bound. Each read is `LIMIT`-bounded.
 */
function readLane(
  db: Database.Database,
  whereClause: string,
  orderDirection: "ASC" | "DESC",
  limit: number,
  cursor?: number,
): JobLaneRow[] {
  return db
    .prepare(
      `WITH lane AS (
         SELECT id, repo_id, pr_number, status, created_at, finished_at, current_attempt FROM jobs
         WHERE ${whereClause}
         ORDER BY jobs.id ${orderDirection} LIMIT ?
       )
       SELECT lane.id, lane.pr_number, lane.status AS stage,
              lane.created_at, lane.finished_at, lane.current_attempt,
              CASE WHEN lane.status != 'queued' AND lane.current_attempt > 0 THEN attempt.id END AS current_attempt_id,
              repositories.owner, repositories.name,
              attempt.started_at AS attempt_started_at,
              attempt.outcome AS attempt_outcome,
              (SELECT at FROM status_events WHERE job_id = lane.id AND status = 'queued' ORDER BY id DESC LIMIT 1) AS queued_at
       FROM lane
       JOIN repositories ON repositories.id = lane.repo_id
       LEFT JOIN attempts AS attempt ON attempt.id = CASE
         WHEN lane.status != 'queued' AND lane.current_attempt > 0 THEN (
           SELECT id FROM attempts WHERE job_id = lane.id AND attempt_number = lane.current_attempt
         )
         ELSE (
           SELECT id FROM attempts WHERE job_id = lane.id ORDER BY attempt_number DESC, id DESC LIMIT 1
         )
       END
       ORDER BY lane.id ${orderDirection}`,
    )
    .all(...(cursor === undefined ? [] : [cursor]), limit) as JobLaneRow[];
}

function readActiveLane(
  db: Database.Database,
  limit: number,
  selection?: Pick<TerminalSession, "jobId" | "attemptId">,
): JobLaneRow[] {
  if (selection !== undefined) {
    const { jobId, attemptId } = selection;
    const newer = readLane(db, `${ACTIVE_LANE_SQL} AND jobs.id >= ?`, "ASC", limit, jobId);
    if (newer[0]?.id === jobId && newer[0].current_attempt_id === attemptId) {
      // Seek from the selected job and reserve space for its next older neighbor.
      const olderLimit = Math.min(limit - 1, Math.max(1, limit - newer.length));
      const older = readLane(db, `${ACTIVE_LANE_SQL} AND jobs.id < ?`, "DESC", olderLimit, jobId);
      if (older.length > 0 && older.every((row) => row.current_attempt_id == null)) {
        const [nextSelectable] = readLane(
          db,
          `${ACTIVE_LANE_SQL} AND jobs.id < ? AND jobs.current_attempt > 0 AND EXISTS (
            SELECT 1 FROM attempts WHERE job_id = jobs.id AND attempt_number = jobs.current_attempt
          )`,
          "DESC",
          1,
          jobId,
        );
        if (nextSelectable !== undefined) older[older.length - 1] = nextSelectable;
      }
      return [...newer.slice(0, limit - older.length).reverse(), ...older];
    }
  }
  return readLane(db, ACTIVE_LANE_SQL, "DESC", limit);
}

type InvocationEvidence = Pick<
  OpenCodeInvocationRow,
  | "invocation_ordinal"
  | "status"
  | "parent_session_id"
  | "actual_primary_agent"
  | "actual_model"
  | "launched_at"
  | "settled_at"
>;

function initialInvocationIdentity(invocation: InvocationEvidence | undefined) {
  const [base, variant, extra] = invocation?.actual_model?.split("#") ?? [];
  const slash = base?.indexOf("/") ?? -1;
  const model =
    base !== undefined && slash > 0 && extra === undefined
      ? { providerID: base.slice(0, slash), id: base.slice(slash + 1), variant }
      : undefined;
  return parseDelegationIdentity({ agent: invocation?.actual_primary_agent, model });
}

function ageSeconds(timestamp: string | null | undefined, nowMs: number): number | null {
  const at = parseTimestamp(timestamp);
  return at === null || !Number.isFinite(nowMs) || at > nowMs
    ? null
    : Math.floor((nowMs - at) / 1000);
}

function recordedStageStep(
  db: Database.Database,
  job: TerminalJobRow,
  attemptId: number,
): number | undefined {
  const events = db
    .prepare(
      "SELECT status, attempt_id FROM status_events WHERE job_id = ? ORDER BY id DESC LIMIT ?",
    )
    .all(job.id, WORKFLOW_STAGES.length + 1) as { status: string; attempt_id: number | null }[];
  const stages = events
    .filter((event) => event.attempt_id === attemptId)
    .map((event) => event.status)
    .reverse();
  const step = stages.length;
  return step > 0 &&
    stages[step - 1] === job.stage &&
    stages.every((stage, index) => stage === WORKFLOW_STAGES[index])
    ? step
    : undefined;
}

function projectPrimarySession(
  db: Database.Database,
  job: TerminalJobRow,
  row: JobLaneRow,
  redact: Redactor,
  now: number,
  options: TerminalSnapshotOptions,
): void {
  job.delegation = "unavailable";
  const attemptId = row.current_attempt_id;
  if (attemptId == null || !row.current_attempt) return;
  job.attempt = row.current_attempt;
  const invocation = db
    .prepare(
      `SELECT invocation_ordinal, status, parent_session_id, actual_primary_agent,
              actual_model, launched_at, settled_at
       FROM opencode_invocations WHERE attempt_id = ?
       ORDER BY invocation_ordinal DESC LIMIT 1`,
    )
    .get(attemptId) as InvocationEvidence | undefined;
  const ordinal = invocation?.invocation_ordinal ?? null;
  const step =
    ordinal === null || ordinal === 1 ? recordedStageStep(db, job, attemptId) : undefined;
  if (step !== undefined) job.stageStep = step;
  let root: DelegationObservationNode | null = null;
  let coverage: DelegationInvocationCoverage | null = null;
  if (ordinal !== null && invocation?.parent_session_id) {
    try {
      const observed = readDelegationSession(db, attemptId, ordinal, invocation.parent_session_id);
      const { node } = observed;
      if (
        node !== null &&
        node.rootSessionId === node.sessionId &&
        node.parentSessionId === null &&
        node.depth === 0 &&
        (node.sourceKind === "session-poll" || node.sourceKind === "event-stream")
      ) {
        root = node;
        coverage = observed.coverage;
      }
    } catch {
      // A telemetry lookup failure leaves the recorded job stage visible.
    }
  }

  const active =
    job.stage === "running" && invocation?.status === "launched" && invocation.settled_at === null;
  const context = { job, attemptId, invocation, now, redact, active, coverage };
  job.primary = projectSession(context, root, "parent", options.activity?.get(attemptId));
  if (job.primary.telemetry === "fresh" && coverage !== null && active) {
    job.delegation =
      coverage.transportState !== "ok" ||
      coverage.gapCount > 0 ||
      coverage.truncated ||
      coverage.nodeLimitReached ||
      coverage.historyPartial
        ? "limited"
        : "available";
  }
  if (root !== null) {
    try {
      const selected = options.selectedSession;
      const selectedChildId =
        selected?.role === "child" &&
        selected.attemptId === attemptId &&
        selected.invocationOrdinal === ordinal
          ? selected.sessionId
          : null;
      const { nodes, omitted } = readDelegationChildren(
        db,
        root,
        TERMINAL_CHILD_LIMIT,
        selectedChildId,
      );
      job.children = nodes.map((node) => projectSession(context, node, "child"));
      job.childOverflow = omitted;
    } catch {
      job.delegation = "unavailable";
    }
  }
}

function projectSession(
  context: {
    job: TerminalJobRow;
    attemptId: number;
    invocation: InvocationEvidence | undefined;
    now: number;
    redact: Redactor;
    active: boolean;
    coverage: DelegationInvocationCoverage | null;
  },
  node: DelegationObservationNode | null,
  role: TerminalSession["role"],
  latest?: TerminalActivity,
): TerminalSession {
  const { job, attemptId, invocation, now, redact, active, coverage } = context;
  const primary = role === "parent" ? invocation : undefined;
  const initial = initialInvocationIdentity(primary);
  const ordinal = invocation?.invocation_ordinal ?? null;
  // The first-assistant identity read verifies the journaled root against its workspace.
  const sessionId =
    node?.sessionId ??
    (initial.agentId !== undefined || initial.model !== undefined
      ? (primary?.parent_session_id ?? null)
      : null);
  const sessionHash = (id: string | null): string =>
    createHash("sha256")
      .update(JSON.stringify([job.id, attemptId, ordinal, id]))
      .digest("hex");
  const reference = sessionHash(sessionId);
  const key = role === "parent" && sessionId !== null ? sessionHash(null) : reference;
  const observationAgeSec = ageSeconds(node?.lastObservedAt, now);
  const stale = node !== null && observationAgeSec !== null && isDelegationNodeStale(node, { now });
  const connected = coverage?.transportState === "ok" || coverage?.transportState === "degraded";
  const telemetry =
    node?.presence !== "observed" || !connected || observationAgeSec === null
      ? "unavailable"
      : stale
        ? "stale"
        : "fresh";
  const observedState = node === null ? "unknown" : projectDelegationState(node, { now });
  const terminal =
    observedState === "succeeded" || observedState === "failed" || observedState === "interrupted";
  const state =
    terminal || (active && telemetry === "fresh")
      ? observedState
      : job.stage === "running" && primary?.status === "journaled"
        ? "queued"
        : "unknown";
  const ended = terminal ? (node?.sourceUpdatedAt ?? primary?.settled_at) : primary?.settled_at;
  const started = node?.sourceCreatedAt ?? primary?.launched_at;
  const elapsedSec =
    ended != null
      ? ageSeconds(started, parseTimestamp(ended) ?? NaN)
      : active && !terminal
        ? ageSeconds(started, now)
        : null;
  const label = (value: string | null | undefined): string | null =>
    value == null ? null : sanitizeTerminalText(redactCredentials(redact(value))) || null;
  const streamAt =
    sessionId !== null && latest?.sessionId === sessionId && latest.invocationOrdinal === ordinal
      ? ageSeconds(latest.at, now)
      : null;
  const sourceAge = ageSeconds(node?.sourceUpdatedAt, now);
  return {
    key,
    reference: sessionId !== null ? reference : ordinal === null ? "unknown" : `inv ${ordinal}`,
    jobId: job.id,
    attemptId,
    invocationOrdinal: ordinal,
    sessionId,
    role,
    agent: label(node?.agent ?? initial.agentId),
    model: label(node?.model ?? initial.model),
    state,
    elapsedSec,
    activityAgeSec: streamAt === null ? sourceAge : Math.min(streamAt, sourceAge ?? streamAt),
    activityLabel:
      streamAt !== null && streamAt <= (sourceAge ?? streamAt) ? label(latest?.label) : null,
    observationAgeSec,
    telemetry,
    cancellationRequested: node?.cancellationRequested ?? false,
  };
}

/**
 * The single most recently completed terminal job. Ordering by finish time
 * (falling back to creation time) means a newer committed success naturally
 * supersedes an older failure instead of surfacing a stale one; only one row is
 * ever read.
 */
function readLatestCompletion(db: Database.Database): JobLaneRow | null {
  const row = db
    .prepare(
      `SELECT jobs.id, jobs.pr_number, jobs.status AS stage,
              jobs.created_at, jobs.finished_at,
              repositories.owner, repositories.name,
              attempt.started_at AS attempt_started_at,
              attempt.outcome AS attempt_outcome,
              (SELECT at FROM status_events WHERE job_id = jobs.id AND status = 'queued' ORDER BY id DESC LIMIT 1) AS queued_at
       FROM jobs
       JOIN repositories ON repositories.id = jobs.repo_id
       LEFT JOIN attempts AS attempt ON attempt.id = (
         SELECT id FROM attempts WHERE job_id = jobs.id ORDER BY attempt_number DESC, id DESC LIMIT 1
       )
       WHERE jobs.status IN ${TERMINAL_STATUS_SQL}
       ORDER BY COALESCE(jobs.finished_at, jobs.created_at) DESC, jobs.id DESC
       LIMIT 1`,
    )
    .get() as JobLaneRow | undefined;
  return row ?? null;
}

/**
 * Build display labels for a fixed set of displayed repositories: the bare
 * repository name unless two displayed names collide, in which case
 * `owner/name` disambiguates. Every component is redacted and sanitized before
 * it leaves this module, so the renderer can print the result verbatim.
 */
function repositoryLabels(redact: Redactor, rows: readonly JobLaneRow[]): string[] {
  const names = rows.map((row) => sanitizeTerminalText(redact(row.name)));
  const owners = rows.map((row) => sanitizeTerminalText(redact(row.owner)));
  // Only distinct owners sharing one displayed name make a label ambiguous;
  // repeated rows of the same repository must not defeat the short label.
  const ownersByName = new Map<string, Set<string>>();
  names.forEach((name, index) => {
    const seen = ownersByName.get(name) ?? new Set<string>();
    seen.add(owners[index] ?? "");
    ownersByName.set(name, seen);
  });
  return names.map((name, index) =>
    (ownersByName.get(name)?.size ?? 0) > 1
      ? // Re-sanitize the concatenation so the combined label still obeys the
        // single-label length bound and printable-ASCII contract.
        sanitizeTerminalText(`${owners[index]}/${name}`)
      : name,
  );
}

/** Project one raw lane row into the bounded display shape. */
function toTerminalRow(
  redact: Redactor,
  row: JobLaneRow,
  repository: string,
  lane: TerminalLane,
  nowMs: number,
): TerminalJobRow {
  const finishedMs = parseTimestamp(row.finished_at);
  return {
    id: row.id,
    repository,
    pr: row.pr_number,
    stage: sanitizeTerminalText(redact(row.stage)),
    elapsedSec: elapsedSeconds(row, nowMs),
    completionAgeSec:
      lane === "recent" && finishedMs !== null
        ? Math.max(0, Math.floor((nowMs - finishedMs) / 1000))
        : null,
    outcome:
      row.attempt_outcome === null ? null : sanitizeTerminalText(redact(row.attempt_outcome)),
    lane,
  };
}

/**
 * Build a bounded, read-only terminal snapshot.
 *
 * Counts are computed over the whole database (never over the previous
 * 50-row dashboard window). `rows` carries only bounded current work
 * (active-first, then queued) and {@link TerminalSnapshot.latestCompletion}
 * carries at most one most recent terminal job; older history stays in the
 * read-only detail logs. Omitted current work is summarized by
 * {@link TerminalSnapshot.overflow}. No statement writes, and every display
 * string is redacted before being sanitized and truncated.
 */
export function readTerminalSnapshot(
  db: Database.Database,
  options: TerminalSnapshotOptions,
): TerminalSnapshot {
  const nowMs = resolveNow(options.now);
  const rowLimit = boundedRowLimit(options.rowLimit);
  const redact: Redactor = createRedactor(options.secrets);

  const repositoryFilter =
    options.configuredRepositoryIds === undefined
      ? ""
      : " WHERE id IN (SELECT value FROM json_each(?))";
  const repositoryCounts = db
    .prepare(
      "SELECT COUNT(*) AS configured, COALESCE(SUM(enabled), 0) AS enabled FROM repositories" +
        repositoryFilter,
    )
    .get(
      ...(options.configuredRepositoryIds === undefined
        ? []
        : [JSON.stringify(options.configuredRepositoryIds)]),
    ) as { configured: number; enabled: number };
  const jobCounts = db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN status IN ${ACTIVE_STATUS_SQL} THEN 1 ELSE 0 END), 0) AS active,
         COALESCE(SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END), 0) AS queued,
         COALESCE(SUM(CASE WHEN status IN ${TERMINAL_STATUS_SQL} THEN 1 ELSE 0 END), 0) AS recent
       FROM jobs`,
    )
    .get() as { active: number; queued: number; recent: number };

  const activeCount = Number(jobCounts.active);
  const activeRows = readActiveLane(
    db,
    rowLimit,
    activeCount > rowLimit ? options.selectedSession : undefined,
  );
  const queuedRows = readLane(db, `jobs.status = 'queued'`, "ASC", rowLimit - activeRows.length);
  const latestRow = readLatestCompletion(db);

  const tagged = [
    ...activeRows.map((row) => ({ row, lane: "active" as const })),
    ...queuedRows.map((row) => ({ row, lane: "queued" as const })),
  ].slice(0, rowLimit);
  const displayed = [
    ...tagged.map((entry) => entry.row),
    ...(latestRow === null ? [] : [latestRow]),
  ];
  const labels = repositoryLabels(redact, displayed);
  const rows = tagged.map((entry, index) => {
    const job = toTerminalRow(redact, entry.row, labels[index] ?? "", entry.lane, nowMs);
    if (entry.lane === "active") projectPrimarySession(db, job, entry.row, redact, nowMs, options);
    return job;
  });
  const references = new Map<string, TerminalSession[]>();
  for (const session of rows.flatMap(jobSessions)) {
    if (session.sessionId === null) continue;
    const prefix = session.reference.slice(0, 10);
    const group = references.get(prefix) ?? [];
    group.push(session);
    references.set(prefix, group);
  }
  for (const group of references.values()) {
    let width = 10;
    while (
      width < 64 &&
      new Set(group.map((session) => session.reference.slice(0, width))).size < group.length
    )
      width++;
    for (const session of group) session.reference = session.reference.slice(0, width);
  }
  const latestCompletion =
    latestRow === null
      ? null
      : toTerminalRow(redact, latestRow, labels[labels.length - 1] ?? "", "recent", nowMs);

  const queuedCount = Number(jobCounts.queued);
  const recentCount = Number(jobCounts.recent);
  const currentCount = activeCount + queuedCount;
  const overflow = Math.max(0, currentCount - rows.length);

  const connection = deriveConnection(options.pollObservation, options.pollIntervalSec, nowMs);

  return {
    readiness: sanitizeTerminalText(redact(options.readiness)),
    connection: connection.connection,
    configured: Number(repositoryCounts.configured),
    enabled: Number(repositoryCounts.enabled),
    lastPollAt: connection.lastPollAt,
    pollAgeSec: connection.pollAgeSec,
    activeCount,
    queuedCount,
    recentCount,
    rows,
    latestCompletion,
    overflow,
  };
}

/** In display and selection order within a job. */
export function jobSessions(job: TerminalJobRow): TerminalSession[] {
  return job.primary === undefined ? [] : [job.primary, ...(job.children ?? [])];
}
