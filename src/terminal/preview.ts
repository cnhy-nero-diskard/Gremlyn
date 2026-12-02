import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type Database from "better-sqlite3";
import { ACTIVITY_BLOCK_LIMIT, activityPath, activityToolLabel } from "../agent/activity.js";
import {
  readDelegationSession,
  readDelegationTransitions,
} from "../store/delegation-observations.js";
import type { TerminalSession } from "./projection.js";

// Bound allocation and parsing even when the file grows between stat and read.
export const MAX_PREVIEW_SNAPSHOT_BYTES = 8 * 1024 * 1024;
export const PREVIEW_EVENT_LIMIT = 32;
export const PREVIEW_LINE_LIMIT = 5;
export const PREVIEW_INTERVAL_MS = 1_000;

interface PreviewEvent {
  seq: number;
  line: string;
}

interface PreviewSnapshot {
  events: PreviewEvent[];
  firstSeq: number;
  lastSeq: number;
  truncated: boolean;
  gap: boolean;
}

type PreviewRead = PreviewSnapshot | "unavailable" | "oversized";

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function projectSnapshot(value: unknown, session: TerminalSession): PreviewRead {
  if (!record(value) || !Array.isArray(value.blocks)) return "unavailable";
  if (value.blocks.length > ACTIVITY_BLOCK_LIMIT) return "oversized";
  let firstSeq = 0;
  let lastSeq = 0;
  let gap = value.streamGapInvocation === session.invocationOrdinal;
  const eligible: PreviewEvent[] = [];
  for (const block of value.blocks as unknown[]) {
    if (
      !record(block) ||
      typeof block.seq !== "number" ||
      !Number.isSafeInteger(block.seq) ||
      block.seq <= lastSeq
    )
      return "unavailable";
    if (firstSeq === 0) firstSeq = block.seq;
    else if (block.seq !== lastSeq + 1) gap = true;
    lastSeq = block.seq;
    if (block.sessionId === undefined || block.invocation === undefined) gap = true;
    if (
      block.sessionId !== session.sessionId ||
      block.rootSessionId !== session.sessionId ||
      block.invocation !== session.invocationOrdinal ||
      block.role !== "parent" ||
      block.parentSessionId !== undefined ||
      block.done !== true ||
      typeof block.text !== "string"
    )
      continue;
    // Narration can repeat short private values or paraphrase the prompt.
    if (block.kind === "text") eligible.push({ seq: block.seq, line: "Agent update" });
    if (block.kind === "tool")
      eligible.push({ seq: block.seq, line: activityToolLabel(block.text) });
  }

  return {
    events: eligible.slice(-PREVIEW_EVENT_LIMIT),
    firstSeq,
    lastSeq,
    truncated: firstSeq > 1 || eligible.length > PREVIEW_EVENT_LIMIT,
    gap,
  };
}

/** Only the selected attempt's bounded snapshot is opened. */
export async function readTerminalPreview(
  dataDir: string,
  session: TerminalSession,
): Promise<PreviewRead> {
  if (session.role !== "parent" || session.sessionId === null || session.invocationOrdinal === null)
    return "unavailable";
  try {
    const file = await open(
      activityPath(dataDir, session.attemptId),
      constants.O_RDONLY | constants.O_NONBLOCK,
    );
    try {
      const before = await file.stat();
      if (!before.isFile()) return "unavailable";
      if (before.size > MAX_PREVIEW_SNAPSHOT_BYTES) return "oversized";
      const content = Buffer.allocUnsafe(before.size + 1);
      const { bytesRead } = await file.read(content, 0, content.length, 0);
      const after = await file.stat();
      if (
        bytesRead !== before.size ||
        after.size !== before.size ||
        after.mtimeMs !== before.mtimeMs
      )
        return "unavailable";
      const value: unknown = JSON.parse(content.toString("utf8", 0, bytesRead));
      return projectSnapshot(value, session);
    } finally {
      await file.close();
    }
  } catch {
    return "unavailable";
  }
}

/** The child observer supplies lifecycle evidence for its exact session, with no transcript source. */
export function readTerminalChildLifecycle(
  db: Database.Database,
  session: TerminalSession,
): PreviewRead {
  const { attemptId, invocationOrdinal, sessionId } = session;
  if (session.role !== "child" || sessionId === null || invocationOrdinal === null)
    return "unavailable";
  const { node, coverage } = readDelegationSession(db, attemptId, invocationOrdinal, sessionId);
  const historyPartial = node?.historyPartial === true || coverage?.historyPartial === true;
  const transitions = readDelegationTransitions(db, {
    attemptId,
    invocationOrdinal,
    sessionId,
    limit: PREVIEW_EVENT_LIMIT + 1,
  });
  const events = transitions.slice(-PREVIEW_EVENT_LIMIT).map((transition) => {
    const state = /^(invoked|running|idle|succeeded|failed|interrupted|unknown)$/.test(
      transition.state,
    )
      ? transition.state
      : "unknown";
    const cancellation = transition.cancellationRequested ? " | cancel requested" : "";
    return { seq: transition.id, line: `Observed ${state}${cancellation}` };
  });
  // The invocation watermark distinguishes a fully evicted child tail from an older read.
  let lastSeq = events.at(-1)?.seq ?? 0;
  if (lastSeq === 0 && historyPartial) {
    const [latest] = readDelegationTransitions(db, { attemptId, invocationOrdinal, limit: 1 });
    lastSeq = latest?.id ?? 0;
  }
  return {
    events,
    firstSeq: events[0]?.seq ?? lastSeq,
    lastSeq,
    truncated: historyPartial || transitions.length > PREVIEW_EVENT_LIMIT,
    gap:
      coverage !== null &&
      (coverage.transportState !== "ok" ||
        coverage.gapCount > 0 ||
        coverage.truncated ||
        coverage.nodeLimitReached),
  };
}

/** One selected peek and at most one asynchronous read, including across selection changes. */
export class TerminalPeek {
  private target: TerminalSession | undefined;
  private pending = false;
  private nextRead = -Infinity;
  private snapshot: PreviewSnapshot | undefined;
  private readError: "unavailable" | "oversized" | undefined;
  private paused: { cursor: number; events: PreviewEvent[] } | undefined;
  private pauseGap = false;
  private selectionGeneration = 0;

  constructor(private readonly read: (session: TerminalSession) => Promise<PreviewRead>) {}

  get open(): boolean {
    return this.target !== undefined;
  }

  select(session?: TerminalSession): void {
    if (this.target?.key === session?.key && this.target?.sessionId === session?.sessionId) return;
    this.selectionGeneration += 1;
    this.target = session;
    this.snapshot = undefined;
    this.readError = undefined;
    this.paused = undefined;
    this.pauseGap = false;
  }

  toggleFollow(): void {
    if (!this.open) return;
    const events = this.snapshot?.events ?? [];
    this.paused =
      this.paused === undefined ? { cursor: events.at(-1)?.seq ?? 0, events } : undefined;
    this.pauseGap = false;
  }

  refresh(session: TerminalSession, now: number): void {
    if (
      this.target?.key !== session.key ||
      this.target.sessionId !== session.sessionId ||
      this.pending ||
      now < this.nextRead
    )
      return;
    const generation = this.selectionGeneration;
    this.pending = true;
    this.nextRead = now + PREVIEW_INTERVAL_MS;
    void this.read(session)
      .then((result) => {
        if (generation !== this.selectionGeneration) return;
        if (typeof result === "string" || result.lastSeq < (this.snapshot?.lastSeq ?? 0)) {
          this.readError = typeof result === "string" ? result : "unavailable";
          return;
        }
        this.snapshot = result;
        this.readError = undefined;
        const first = result.events[0]?.seq ?? result.firstSeq;
        if (this.paused && this.paused.cursor > 0 && first > this.paused.cursor) {
          this.paused = {
            cursor: result.events.at(-1)?.seq ?? result.lastSeq,
            events: result.events,
          };
          this.pauseGap = true;
        }
      })
      .catch(() => {
        if (generation === this.selectionGeneration) this.readError = "unavailable";
      })
      .finally(() => {
        this.pending = false;
      });
  }

  lines(session: TerminalSession, budget: number): string[] {
    if (
      this.target?.key !== session.key ||
      this.target.sessionId !== session.sessionId ||
      budget <= 0
    )
      return [];
    const visible = this.paused?.events ?? this.snapshot?.events ?? [];
    const status = this.paused === undefined ? "Following" : "Paused";
    const lastEvent = visible.at(-1);
    const notices: string[] = [];
    if (session.role === "child") notices.push("Output unavailable");
    if (this.pauseGap) notices.push("Paused output evicted");
    if (this.readError === "oversized") notices.push("Snapshot too large");
    if (
      this.snapshot?.gap ||
      (this.snapshot !== undefined &&
        (this.readError !== undefined || session.telemetry !== "fresh"))
    )
      notices.push("Coverage gap");
    if (visible.length === 0 && session.role === "parent") {
      notices.push(
        this.paused?.cursor === 0
          ? "No output at pause"
          : this.snapshot === undefined &&
              this.readError === undefined &&
              session.sessionId !== null
            ? "Waiting for output"
            : this.snapshot && this.readError === undefined
              ? "No safe output retained"
              : "Output unavailable",
      );
    }
    if (this.snapshot?.truncated || visible.length > Math.min(PREVIEW_LINE_LIMIT, budget - 1))
      notices.push(session.role === "child" ? "History truncated" : "Output truncated");
    const header = [lastEvent ? `${status} #${lastEvent.seq}` : status, ...notices].join(" | ");
    const limit = Math.min(PREVIEW_LINE_LIMIT, budget - 1);
    return [header, ...(limit > 0 ? visible.slice(-limit).map((event) => event.line) : [])];
  }
}
