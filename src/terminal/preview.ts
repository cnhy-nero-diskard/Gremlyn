import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type Database from "better-sqlite3";
import {
  ACTIVITY_BLOCK_LIMIT,
  activityPath,
  activityToolLabel,
  redactCredentials,
} from "../agent/activity.js";
import { createRedactor } from "../log/redact.js";
import { readDelegationTransitions } from "../store/delegation-observations.js";
import { sanitizeTerminalText, type TerminalSession } from "./projection.js";

// Bound allocation and parsing even when the file grows between stat and read.
export const MAX_PREVIEW_SNAPSHOT_BYTES = 8 * 1024 * 1024;
export const PREVIEW_EVENT_LIMIT = 32;
export const PREVIEW_LINE_LIMIT = 5;
export const PREVIEW_LINE_WIDTH = 200;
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

const PRIVATE_TEXT =
  /(?:^|[\r\n])\s*(?:(?:system|developer|user|prompt)\s*:|repository-specific instructions:)|\[(?:BEGIN UNTRUSTED REVIEW CONTEXT|ORCHESTRATOR-AUTHORED)|-----BEGIN [A-Z ]*PRIVATE KEY-----/iu;
const CREDENTIAL_VALUE =
  /\b((?:[a-z0-9_]*[_-])?(?:api[_-]?key|access[_-]?token|client[_-]?secret|password|token|secret)\b["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)|\b(Basic\s+)[A-Za-z0-9+/=]{8,}/gi;
const URL_CREDENTIAL = /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+:[^\s/@]+@/gi;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function projectSnapshot(
  value: unknown,
  session: TerminalSession,
  secrets: readonly string[],
): PreviewRead {
  if (!record(value) || !Array.isArray(value.blocks)) return "unavailable";
  if (value.blocks.length > ACTIVITY_BLOCK_LIMIT) return "oversized";
  const redact = createRedactor(secrets);
  let firstSeq = 0;
  let lastSeq = 0;
  let gap = value.streamGapInvocation === session.invocationOrdinal;
  const eligible: { seq: number; kind: "tool" | "text"; text: string }[] = [];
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
    if (block.kind === "tool" || (block.kind === "text" && block.privatePrompt === false))
      eligible.push({ seq: block.seq, kind: block.kind, text: block.text });
  }

  let truncated = firstSeq > 1 || eligible.length > PREVIEW_EVENT_LIMIT;
  const events: PreviewEvent[] = [];
  for (const { seq, kind, text } of eligible.slice(-PREVIEW_EVENT_LIMIT)) {
    if (kind === "tool") {
      events.push({ seq, line: activityToolLabel(text) });
      continue;
    }
    if (PRIVATE_TEXT.test(text)) continue;
    const clean = sanitizeTerminalText(redact(text), MAX_PREVIEW_SNAPSHOT_BYTES);
    if (PRIVATE_TEXT.test(clean)) continue;
    const safe = redactCredentials(redact(clean))
      .replace(CREDENTIAL_VALUE, "$1$2[redacted]")
      .replace(URL_CREDENTIAL, "$1[redacted]@");
    const clipped = safe.length > PREVIEW_LINE_WIDTH;
    truncated ||= clipped;
    if (safe)
      events.push({ seq, line: clipped ? safe.slice(0, PREVIEW_LINE_WIDTH - 3) + "..." : safe });
  }
  return { events, firstSeq, lastSeq, truncated, gap };
}

/** Only the selected attempt's bounded snapshot is opened. */
export async function readTerminalPreview(
  dataDir: string,
  session: TerminalSession,
  secrets: readonly string[],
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
      return projectSnapshot(value, session, secrets);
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
  if (session.role !== "child" || session.sessionId === null || session.invocationOrdinal === null)
    return "unavailable";
  const transitions = readDelegationTransitions(db, {
    attemptId: session.attemptId,
    invocationOrdinal: session.invocationOrdinal,
    sessionId: session.sessionId,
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
  return {
    events,
    firstSeq: events[0]?.seq ?? 0,
    lastSeq: events.at(-1)?.seq ?? 0,
    truncated: transitions.length > PREVIEW_EVENT_LIMIT,
    gap: false,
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
    this.paused = this.paused === undefined ? { cursor: events.at(-1)?.seq ?? 0, events } : undefined;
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
    const header = [status, ...notices].join(" | ");
    const limit = Math.min(PREVIEW_LINE_LIMIT, budget - 1);
    return [header, ...(limit > 0 ? visible.slice(-limit).map((event) => event.line) : [])];
  }
}
