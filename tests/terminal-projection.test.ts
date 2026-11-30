import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store/db.js";
import {
  markDelegationObservationsUnknownOnRestart,
  recordDelegationCancellationRequest,
  recordDelegationCoverage,
  recordDelegationObservation,
} from "../src/store/delegation-observations.js";
import { snapshotLines } from "../src/terminal/controller.js";
import {
  DEFAULT_TERMINAL_ROW_LIMIT,
  DEFAULT_TERMINAL_TEXT_LENGTH,
  MAX_TERMINAL_ROW_LIMIT,
  readTerminalSnapshot,
  sanitizeTerminalText,
  type TerminalJobRow,
  type TerminalSnapshotOptions,
} from "../src/terminal/projection.js";

/**
 * Task 3.1: safe read-only terminal projections. These tests exercise the
 * whitelist SQL boundary, observed-only health, full-database counts with a
 * bounded prioritized row set, retry-accurate durations and untrusted-label
 * handling (control/ANSI/OSC stripping, secret redaction, instruction omission).
 */

const NOW = Date.parse("2026-10-12T12:00:00.000Z");
const SECRET = "super-secret-value";

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function options(overrides: Partial<TerminalSnapshotOptions> = {}): TerminalSnapshotOptions {
  return {
    now: NOW,
    pollIntervalSec: 60,
    readiness: "ready",
    secrets: [],
    ...overrides,
  };
}

function addRepo(store: Store, owner: string, name: string, enabled = 1): number {
  return Number(
    store.db
      .prepare(
        `INSERT INTO repositories
           (owner, name, source_path, workspace_root, agent, model, provider, effort, enabled)
         VALUES (?, ?, 'source', 'workspaces', 'cline', 'model', 'provider', 'high', ?)`,
      )
      .run(owner, name, enabled).lastInsertRowid,
  );
}

function addJob(
  store: Store,
  repoId: number,
  status: string,
  opts: {
    pr?: number;
    commentId?: number;
    createdAt?: string;
    finishedAt?: string | null;
    reviewContext?: string | null;
  } = {},
): number {
  return Number(
    store.db
      .prepare(
        `INSERT INTO jobs
           (repo_id, pr_number, comment_id, command, status, created_at, finished_at, review_context)
         VALUES (?, ?, ?, 'RESOLVE', ?, ?, ?, ?)`,
      )
      .run(
        repoId,
        opts.pr ?? 1,
        opts.commentId ?? 1,
        status,
        opts.createdAt ?? iso(NOW),
        opts.finishedAt ?? null,
        opts.reviewContext ?? null,
      ).lastInsertRowid,
  );
}

function addAttempt(
  store: Store,
  jobId: number,
  attemptNumber: number,
  opts: { startedAt?: string | null; outcome?: string | null } = {},
): number {
  return Number(
    store.db
      .prepare(
        `INSERT INTO attempts
           (job_id, attempt_number, agent, model, provider, effort, started_at, outcome)
         VALUES (?, ?, 'cline', 'model', 'provider', 'high', ?, ?)`,
      )
      .run(jobId, attemptNumber, opts.startedAt ?? null, opts.outcome ?? null).lastInsertRowid,
  );
}

function addStatusEvent(
  store: Store,
  jobId: number,
  status: string,
  at: string,
  attemptId: number | null = null,
): void {
  store.db
    .prepare("INSERT INTO status_events (job_id, attempt_id, status, at) VALUES (?, ?, ?, ?)")
    .run(jobId, attemptId, status, at);
}

function rowById(rows: TerminalJobRow[], id: number): TerminalJobRow {
  const row = rows.find((candidate) => candidate.id === id);
  assert.ok(row, `expected a row for job ${id}`);
  return row;
}

/* ------------------------------------------------------------------ *
 * sanitizeTerminalText
 * ------------------------------------------------------------------ */

test("sanitizeTerminalText strips CSI, OSC, escapes and controls", () => {
  assert.equal(sanitizeTerminalText("a\u001b[2Jb"), "ab");
  assert.equal(sanitizeTerminalText("a\u001b]8;;http://evil.example\u0007b"), "ab");
  assert.equal(sanitizeTerminalText("a\u001b]0;title\u001b\\b"), "ab");
  assert.equal(sanitizeTerminalText("a\u001bMb"), "ab");
  assert.equal(sanitizeTerminalText("a\u0007b"), "a b");
  // Newlines and tabs never split the single-line surface.
  assert.equal(sanitizeTerminalText("a\nb\tc"), "a b c");
});

test("sanitizeTerminalText falls back to ASCII, collapses whitespace and bounds length", () => {
  assert.equal(sanitizeTerminalText("caf\u00e9"), "caf?");
  assert.equal(sanitizeTerminalText("\ud83d\ude00ok"), "??ok");
  assert.equal(sanitizeTerminalText("  a   b  "), "a b");
  assert.equal(sanitizeTerminalText("abcdefgh", 4), "abcd");
  assert.equal(sanitizeTerminalText("abcdefgh", 0), "");
  assert.equal(sanitizeTerminalText("x".repeat(500)).length, DEFAULT_TERMINAL_TEXT_LENGTH);
});

/* ------------------------------------------------------------------ *
 * Observed health (unknown / stale / failed) and repository counts
 * ------------------------------------------------------------------ */

test("connection health is derived only from explicit polling observations", () => {
  const store = new Store({ dataDir: ".", file: ":memory:" });
  try {
    // No observation at all, even with a ready readiness label, is unknown.
    const none = readTerminalSnapshot(store.db, options({ readiness: "ready" }));
    assert.equal(none.connection, "unknown");
    assert.equal(none.lastPollAt, null);
    assert.equal(none.pollAgeSec, null);
    assert.equal(none.readiness, "ready");

    const fresh = readTerminalSnapshot(
      store.db,
      options({
        readiness: "starting",
        pollObservation: { lastSuccessAt: NOW - 10_000, failed: false },
      }),
    );
    assert.equal(fresh.connection, "healthy");
    assert.equal(fresh.lastPollAt, iso(NOW - 10_000));
    assert.equal(fresh.pollAgeSec, 10);

    const slowButHealthy = readTerminalSnapshot(
      store.db,
      options({ pollObservation: { lastSuccessAt: NOW - 65_000, failed: false } }),
    );
    assert.equal(slowButHealthy.connection, "healthy", "normal API latency gets missed-poll grace");
    assert.equal(slowButHealthy.pollAgeSec, 65);

    const stale = readTerminalSnapshot(
      store.db,
      options({ pollObservation: { lastSuccessAt: NOW - 180_000, failed: false } }),
    );
    assert.equal(stale.connection, "stale");
    assert.equal(stale.pollAgeSec, 180);

    const failedAfterSuccess = readTerminalSnapshot(
      store.db,
      options({ pollObservation: { lastSuccessAt: NOW - 10_000, failed: true } }),
    );
    assert.equal(failedAfterSuccess.connection, "failed");
    assert.equal(failedAfterSuccess.lastPollAt, iso(NOW - 10_000));

    const failedWithoutSuccess = readTerminalSnapshot(
      store.db,
      options({ pollObservation: { lastSuccessAt: null, failed: true } }),
    );
    assert.equal(failedWithoutSuccess.connection, "failed");
    assert.equal(failedWithoutSuccess.lastPollAt, null);
    assert.equal(failedWithoutSuccess.pollAgeSec, null);

    // A whitespace-only interval cannot fabricate freshness for a real age.
    const zeroInterval = readTerminalSnapshot(
      store.db,
      options({
        pollIntervalSec: Number.NaN,
        pollObservation: { lastSuccessAt: NOW - 5_000, failed: false },
      }),
    );
    assert.equal(zeroInterval.connection, "stale");
  } finally {
    store.close();
  }
});

test("counts cover every configured repository including disabled ones", () => {
  const store = new Store({ dataDir: ".", file: ":memory:" });
  try {
    const enabledRepo = addRepo(store, "acme", "widgets", 1);
    const disabledRepo = addRepo(store, "acme", "legacy", 0);
    addJob(store, disabledRepo, "queued", { pr: 7 });

    const snapshot = readTerminalSnapshot(store.db, options());
    assert.equal(snapshot.configured, 2);
    assert.equal(snapshot.enabled, 1);
    const runtime = readTerminalSnapshot(
      store.db,
      options({ configuredRepositoryIds: [enabledRepo] }),
    );
    assert.equal(
      runtime.configured,
      1,
      "retained historical repository rows are not current configuration",
    );
    assert.equal(runtime.enabled, 1);
    assert.equal(
      readTerminalSnapshot(store.db, options({ configuredRepositoryIds: [] })).configured,
      0,
    );
    // A disabled repository's queued job stays visible rather than vanishing.
    assert.equal(snapshot.queuedCount, 1);
    assert.equal(snapshot.rows.length, 1);
    assert.equal(snapshot.rows[0]?.repository, "legacy");
    // Disabled repositories never make an unobserved connection look healthy.
    assert.equal(snapshot.connection, "unknown");
    void enabledRepo;
  } finally {
    store.close();
  }
});

/* ------------------------------------------------------------------ *
 * Full-database counts, lane priority and overflow
 * ------------------------------------------------------------------ */

test("counts span the full database while rows stay bounded and prioritized", () => {
  const store = new Store({ dataDir: ".", file: ":memory:" });
  try {
    const repo = addRepo(store, "acme", "widgets");
    for (let i = 0; i < 60; i += 1) {
      addJob(store, repo, "running", { pr: 100 + i, commentId: 100 + i });
    }
    for (let i = 0; i < 60; i += 1) {
      addJob(store, repo, "queued", { pr: 200 + i, commentId: 200 + i });
    }

    const snapshot = readTerminalSnapshot(store.db, options({ rowLimit: 65 }));
    // Counts are not the dashboard's 50-row window.
    assert.equal(snapshot.activeCount, 60);
    assert.equal(snapshot.queuedCount, 60);
    assert.equal(snapshot.recentCount, 0);

    assert.equal(snapshot.rows.length, 65);
    assert.equal(
      snapshot.rows.slice(0, 60).every((row) => row.stage === "running"),
      true,
    );
    assert.equal(
      snapshot.rows.slice(60).every((row) => row.stage === "queued"),
      true,
    );
    // Active lane newest-first; queued lane oldest-first (FIFO).
    const activeIds = snapshot.rows.slice(0, 60).map((row) => row.id);
    assert.equal(activeIds[0]!, Math.max(...activeIds));
    const queuedIds = snapshot.rows.slice(60).map((row) => row.id);
    assert.equal(queuedIds[0]!, Math.min(...queuedIds));

    // Overflow is the exact aggregate of omitted displayable jobs.
    assert.equal(snapshot.overflow, 120 - 65);
  } finally {
    store.close();
  }
});

test("a small active lane yields to queued rows and reports accurate overflow", () => {
  const store = new Store({ dataDir: ".", file: ":memory:" });
  try {
    const repo = addRepo(store, "acme", "widgets");
    addJob(store, repo, "running", { pr: 1 });
    addJob(store, repo, "validating", { pr: 2 });
    for (let i = 0; i < 60; i += 1) {
      addJob(store, repo, "queued", { pr: 100 + i, commentId: 100 + i });
    }

    const snapshot = readTerminalSnapshot(store.db, options({ rowLimit: 5 }));
    assert.equal(snapshot.activeCount, 2);
    assert.equal(snapshot.queuedCount, 60);
    assert.equal(snapshot.rows.length, 5);
    assert.deepEqual(
      snapshot.rows.map((row) => row.stage),
      ["validating", "running", "queued", "queued", "queued"],
    );
    assert.equal(snapshot.overflow, 62 - 5);
  } finally {
    store.close();
  }
});

/* ------------------------------------------------------------------ *
 * Lifecycle and retry-accurate durations
 * ------------------------------------------------------------------ */

test("durations use the latest attempt, then requeue time, then created_at", () => {
  const store = new Store({ dataDir: ".", file: ":memory:" });
  try {
    const repo = addRepo(store, "acme", "widgets");
    const now = NOW + 40_000;

    // Retried then running: the newest (second) attempt measures the run.
    const running = addJob(store, repo, "running", { pr: 1, createdAt: iso(NOW) });
    addAttempt(store, running, 1, { startedAt: iso(NOW + 1_000), outcome: "agent-failed" });
    addAttempt(store, running, 2, { startedAt: iso(NOW + 10_000), outcome: null });

    // Terminal: measures from the attempt to the recorded finish.
    const done = addJob(store, repo, "succeeded", {
      pr: 2,
      createdAt: iso(NOW),
      finishedAt: iso(NOW + 25_000),
    });
    addAttempt(store, done, 1, { startedAt: iso(NOW + 5_000), outcome: "succeeded" });

    // Never started, waiting since the last requeue event.
    const waiting = addJob(store, repo, "queued", { pr: 3, createdAt: iso(NOW) });
    addStatusEvent(store, waiting, "queued", iso(NOW + 30_000));

    // Explicit retry: newest attempt has no started_at, so the requeue wins
    // rather than the stale first-attempt timestamp.
    const retried = addJob(store, repo, "queued", { pr: 4, createdAt: iso(NOW) });
    const firstAttempt = addAttempt(store, retried, 1, {
      startedAt: iso(NOW + 2_000),
      outcome: "failed",
    });
    addStatusEvent(store, retried, "failed", iso(NOW + 20_000), firstAttempt);
    addStatusEvent(store, retried, "queued", iso(NOW + 34_000));
    addAttempt(store, retried, 2, { startedAt: null, outcome: null });

    const snapshot = readTerminalSnapshot(store.db, options({ now }));
    assert.equal(rowById(snapshot.rows, running).elapsedSec, 30);
    assert.equal(rowById(snapshot.rows, running).stage, "running");
    assert.equal(rowById(snapshot.rows, running).outcome, null);
    // The terminal job is no longer a current row: it is the single completion.
    assert.ok(snapshot.latestCompletion);
    assert.equal(snapshot.latestCompletion?.id, done);
    assert.equal(snapshot.latestCompletion?.elapsedSec, 20);
    assert.equal(snapshot.latestCompletion?.completionAgeSec, 15);
    assert.equal(snapshot.latestCompletion?.outcome, "succeeded");
    assert.equal(rowById(snapshot.rows, waiting).elapsedSec, 10);
    assert.equal(rowById(snapshot.rows, retried).elapsedSec, 6);
  } finally {
    store.close();
  }
});

test("unparseable timestamps never produce NaN durations", () => {
  const store = new Store({ dataDir: ".", file: ":memory:" });
  try {
    const repo = addRepo(store, "acme", "widgets");
    const bad = addJob(store, repo, "running", { pr: 1, createdAt: "not-a-date" });
    addAttempt(store, bad, 1, { startedAt: "also-not-a-date", outcome: null });

    const snapshot = readTerminalSnapshot(store.db, options());
    const row = rowById(snapshot.rows, bad);
    assert.equal(row.elapsedSec, 0);
    assert.equal(Number.isInteger(row.elapsedSec), true);
  } finally {
    store.close();
  }
});

/* ------------------------------------------------------------------ *
 * Untrusted labels, secrets and instruction omission
 * ------------------------------------------------------------------ */

test("labels are stripped, redacted and ASCII-fallback safe; instructions never appear", () => {
  const store = new Store({ dataDir: ".", file: ":memory:" });
  try {
    const repo = addRepo(store, "ac\u001b[2Jme", "wid\u001b]0;x\u0007gets", 1);
    // Private instruction text and review context must never be selected.
    const instruction = "TOP-SECRET-INSTRUCTION";
    store.db
      .prepare("UPDATE repositories SET agent_instructions = ? WHERE id = ?")
      .run(instruction, repo);
    const job = addJob(store, repo, "failed", {
      pr: 5,
      createdAt: iso(NOW),
      finishedAt: iso(NOW + 1_000),
      reviewContext: JSON.stringify({ feedback: instruction }),
    });
    addAttempt(store, job, 1, { startedAt: iso(NOW), outcome: "failed" });

    const secretRepo = addRepo(store, "acme", `widgets-${SECRET}`, 1);
    addJob(store, secretRepo, "queued", { pr: 6 });

    const snapshot = readTerminalSnapshot(store.db, options({ secrets: [SECRET], rowLimit: 15 }));
    const primary = snapshot.latestCompletion;
    assert.ok(primary);
    assert.equal(primary?.id, job);
    // The bare repository name is used because no displayed name collides.
    assert.equal(primary?.repository, "widgets");
    assert.equal(primary?.stage, "failed");
    assert.equal(primary?.outcome, "failed");

    const secretRow = rowById(snapshot.rows, job + 1);
    assert.equal(secretRow.repository, "widgets-[redacted]");

    // Every emitted string is printable ASCII with no escape introducers.
    const serialized = JSON.stringify(snapshot);
    assert.equal(serialized.includes(instruction), false);
    assert.equal(serialized.includes(SECRET), false);
    // eslint-disable-next-line no-control-regex -- deliberate control-character scan
    assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(serialized), false);
    assert.equal(/[^\u0020-\u007e]/.test(serialized), false);
  } finally {
    store.close();
  }
});

/* ------------------------------------------------------------------ *
 * Read-only behavior and bounding
 * ------------------------------------------------------------------ */

test("readTerminalSnapshot performs no mutations", () => {
  const store = new Store({ dataDir: ".", file: ":memory:" });
  try {
    const repo = addRepo(store, "acme", "widgets");
    const job = addJob(store, repo, "running", { pr: 1 });
    addAttempt(store, job, 1, { startedAt: iso(NOW), outcome: null });

    const dump = (): unknown => ({
      jobs: store.db
        .prepare("SELECT id, status, current_attempt, finished_at FROM jobs ORDER BY id")
        .all(),
      attempts: store.db.prepare("SELECT id, outcome, started_at FROM attempts ORDER BY id").all(),
      events: store.db.prepare("SELECT id, status, at FROM status_events ORDER BY id").all(),
      repositories: store.db.prepare("SELECT id, enabled FROM repositories ORDER BY id").all(),
    });
    const before = JSON.stringify(dump());
    readTerminalSnapshot(store.db, options());
    const after = JSON.stringify(dump());
    assert.equal(after, before);
    assert.equal(store.db.inTransaction, false);
  } finally {
    store.close();
  }
});

test("rowLimit defaults and clamps into a bounded, usable integer for current work", () => {
  const store = new Store({ dataDir: ".", file: ":memory:" });
  try {
    const repo = addRepo(store, "acme", "widgets");
    for (let i = 0; i < 5; i += 1) {
      addJob(store, repo, "queued", { pr: 10 + i, commentId: 10 + i });
    }

    const byDefault = readTerminalSnapshot(store.db, options());
    assert.equal(byDefault.rows.length, 5);
    assert.ok(DEFAULT_TERMINAL_ROW_LIMIT >= 5);

    const clampedLow = readTerminalSnapshot(store.db, options({ rowLimit: 0 }));
    assert.equal(clampedLow.rows.length, 1);
    assert.equal(clampedLow.overflow, 4);

    const clampedHigh = readTerminalSnapshot(store.db, options({ rowLimit: 10_000 }));
    assert.equal(clampedHigh.rows.length, 5);
    assert.ok(MAX_TERMINAL_ROW_LIMIT >= 5);
  } finally {
    store.close();
  }
});

/* ------------------------------------------------------------------ *
 * Refinement: compact current-work surface for a busy history
 * ------------------------------------------------------------------ */

test("an idle daemon with hundreds of completed jobs shows no history rows and one latest completion", () => {
  const store = new Store({ dataDir: ".", file: ":memory:" });
  try {
    const repo = addRepo(store, "acme", "widgets");
    for (let i = 0; i < 240; i += 1) {
      const finishedAt = iso(NOW - (240 - i) * 1_000);
      const failure = i % 7 === 0;
      const id = addJob(store, repo, failure ? "failed" : "succeeded", {
        pr: 1_000 + i,
        commentId: 1_000 + i,
        createdAt: iso(NOW - (240 - i) * 2_000),
        finishedAt,
      });
      addAttempt(store, id, 1, {
        startedAt: iso(NOW - (240 - i) * 2_000),
        outcome: failure ? "failed" : "succeeded",
      });
    }

    const snapshot = readTerminalSnapshot(store.db, options());
    assert.equal(snapshot.activeCount, 0);
    assert.equal(snapshot.queuedCount, 0);
    assert.equal(snapshot.recentCount, 240);
    // No historical rows are listed, and history is not reported as overflow.
    assert.deepEqual(snapshot.rows, []);
    assert.equal(snapshot.overflow, 0);
    // Exactly one completion, the newest by finish time.
    assert.ok(snapshot.latestCompletion);
    assert.equal(snapshot.latestCompletion?.pr, 1_239);
    assert.equal(snapshot.latestCompletion?.stage, "succeeded");
    assert.equal(snapshot.latestCompletion?.lane, "recent");
  } finally {
    store.close();
  }
});

test("the latest completion is the newest finish, so a success supersedes an older failure", () => {
  const store = new Store({ dataDir: ".", file: ":memory:" });
  try {
    const repo = addRepo(store, "acme", "widgets");
    const olderFailure = addJob(store, repo, "failed", {
      pr: 1,
      createdAt: iso(NOW - 60_000),
      finishedAt: iso(NOW - 50_000),
    });
    addAttempt(store, olderFailure, 1, { startedAt: iso(NOW - 60_000), outcome: "failed" });

    const newerSuccess = addJob(store, repo, "succeeded", {
      pr: 2,
      createdAt: iso(NOW - 30_000),
      finishedAt: iso(NOW - 10_000),
    });
    addAttempt(store, newerSuccess, 1, {
      startedAt: iso(NOW - 30_000),
      outcome: "succeeded",
    });

    const snapshot = readTerminalSnapshot(store.db, options());
    // Job ids descend newer-first, but ordering is by finish time, so the
    // stale failure is never surfaced over the newer success.
    assert.equal(snapshot.latestCompletion?.id, newerSuccess);
    assert.equal(snapshot.latestCompletion?.stage, "succeeded");
    assert.equal(
      snapshot.latestCompletion?.id === olderFailure,
      false,
      "an older failure must not supersede a newer success",
    );

    // A genuinely newer failure still surfaces naturally.
    const newestFailure = addJob(store, repo, "failed", {
      pr: 3,
      createdAt: iso(NOW - 5_000),
      finishedAt: iso(NOW - 1_000),
    });
    addAttempt(store, newestFailure, 1, { startedAt: iso(NOW - 5_000), outcome: "failed" });
    const after = readTerminalSnapshot(store.db, options());
    assert.equal(after.latestCompletion?.id, newestFailure);
    assert.equal(after.latestCompletion?.stage, "failed");
  } finally {
    store.close();
  }
});

test("overflow counts only bounded current active/queued work, never terminal history", () => {
  const store = new Store({ dataDir: ".", file: ":memory:" });
  try {
    const repo = addRepo(store, "acme", "widgets");
    for (let i = 0; i < 50; i += 1) {
      addJob(store, repo, "running", { pr: 100 + i, commentId: 100 + i });
    }
    for (let i = 0; i < 50; i += 1) {
      addJob(store, repo, "queued", { pr: 300 + i, commentId: 300 + i });
    }
    for (let i = 0; i < 200; i += 1) {
      addJob(store, repo, "succeeded", {
        pr: 500 + i,
        commentId: 500 + i,
        finishedAt: iso(NOW - i * 1_000),
      });
    }

    const snapshot = readTerminalSnapshot(store.db, options({ rowLimit: 10 }));
    assert.equal(snapshot.activeCount, 50);
    assert.equal(snapshot.queuedCount, 50);
    assert.equal(snapshot.recentCount, 200);
    assert.equal(snapshot.rows.length, 10);
    // Only the 90 omitted current jobs count; 200 terminal jobs do not.
    assert.equal(snapshot.overflow, 100 - 10);
    assert.equal(
      snapshot.rows.every((row) => row.lane === "active"),
      true,
    );
  } finally {
    store.close();
  }
});

test("colliding display names fall back to owner/name while unique names stay short", () => {
  const store = new Store({ dataDir: ".", file: ":memory:" });
  try {
    const acme = addRepo(store, "acme", "widgets");
    const beta = addRepo(store, "beta", "widgets");
    addJob(store, acme, "running", { pr: 1 });
    addJob(store, beta, "queued", { pr: 2 });

    const snapshot = readTerminalSnapshot(store.db, options());
    // Both displayed "widgets" names collide across lanes, so owner/name is
    // kept to remove the ambiguity.
    assert.deepEqual(
      snapshot.rows.map((row) => row.repository),
      ["acme/widgets", "beta/widgets"],
    );
  } finally {
    store.close();
  }

  const unique = new Store({ dataDir: ".", file: ":memory:" });
  try {
    const acme = addRepo(unique, "acme", "widgets");
    const only = addRepo(unique, "acme", "gadgets");
    addJob(unique, acme, "running", { pr: 1 });
    addJob(unique, only, "queued", { pr: 3 });

    const snapshot = readTerminalSnapshot(unique.db, options());
    // With no displayed collision the bare repository name is enough.
    assert.deepEqual(
      snapshot.rows.map((row) => row.repository),
      ["widgets", "gadgets"],
    );
  } finally {
    unique.close();
  }
});

test("a colliding owner/name label stays within the single-label sanitization bound", () => {
  const store = new Store({ dataDir: ".", file: ":memory:" });
  try {
    // Two owners, one shared name, so owner/name disambiguation is required and
    // the concatenation must still obey the length bound and ASCII contract.
    const ownerA = "a".repeat(300);
    const ownerB = "b".repeat(300);
    const acme = addRepo(store, ownerA, "widgets");
    const beta = addRepo(store, ownerB, "widgets");
    addJob(store, acme, "running", { pr: 1 });
    addJob(store, beta, "queued", { pr: 2 });

    const snapshot = readTerminalSnapshot(store.db, options());
    assert.equal(snapshot.rows.length, 2);
    for (const row of snapshot.rows) {
      assert.ok(
        row.repository.length <= DEFAULT_TERMINAL_TEXT_LENGTH,
        `label must not exceed ${DEFAULT_TERMINAL_TEXT_LENGTH} chars`,
      );
      assert.equal(row.repository.length > 0, true);
    }
    const [first, second] = snapshot.rows.map((row) => row.repository);
    assert.notEqual(first, second, "distinct owners keep distinct labels");
    assert.equal(
      /[^\u0020-\u007e]/.test(snapshot.rows.map((row) => row.repository).join("")),
      false,
    );
  } finally {
    store.close();
  }
});

test("the monitor correlates only current attempts and verified runtime session evidence", () => {
  const store = new Store({ dataDir: ".", file: ":memory:" });
  try {
    const repo = addRepo(store, "acme", "widgets");
    const otherRepo = addRepo(store, "beta", "gadgets");
    const job = addJob(store, repo, "running", { pr: 17 });
    const other = addJob(store, otherRepo, "running", { pr: 28 });
    const previous = addAttempt(store, job, 1);
    const current = addAttempt(store, job, 2, { startedAt: iso(NOW - 30_000) });
    const otherAttempt = addAttempt(store, other, 1, { startedAt: iso(NOW - 15_000) });
    const setCurrent = store.db.prepare("UPDATE jobs SET current_attempt = ? WHERE id = ?");
    setCurrent.run(2, job);
    setCurrent.run(1, other);
    const launch = store.db.prepare(
      `INSERT INTO opencode_invocations (attempt_id, invocation_ordinal, status, requested_source,
       parent_session_id, actual_model, launched_at) VALUES (?, ?, 'launched', 'default', ?, 'unverified', ?)`,
    );
    launch.run(previous, 1, "ses_old", iso(NOW - 20_000));
    launch.run(current, 1, "ses_current", iso(NOW - 20_000));
    launch.run(otherAttempt, 1, "ses_unverified", iso(NOW - 5_000));
    const observe = (attemptId: number, sessionId: string, at: string) => {
      assert.equal(
        recordDelegationObservation(store.db, {
          attemptId,
          invocationOrdinal: 1,
          sessionId,
          rootSessionId: sessionId,
          depth: 0,
          sourceKind: "session-poll",
          agent: "observed-agent",
          model: "runtime/observed-model",
          observedAt: at,
          sourceCreatedAt: iso(NOW - 19_000),
          sourceUpdatedAt: iso(NOW - 12_000),
          active: true,
        }).ok,
        true,
      );
    };
    observe(previous, "ses_old", iso(NOW));
    observe(current, "ses_current", iso(NOW - 1_000));
    addStatusEvent(store, job, "preparing", iso(NOW - 30_000), current);
    addStatusEvent(store, job, "running", iso(NOW - 20_000), current);
    const activity = new Map([
      [
        current,
        {
          sessionId: "ses_current",
          invocationOrdinal: 1,
          at: iso(NOW - 2_000),
          label: "Tool test",
        },
      ],
    ]);
    const read = (now = NOW) => readTerminalSnapshot(store.db, options({ now, activity }));

    const snapshot = read();
    const primary = rowById(snapshot.rows, job);
    const unknown = rowById(snapshot.rows, other);
    assert.equal(primary.attempt, 2);
    assert.equal(primary.stageStep, 2);
    assert.equal(primary.elapsedSec, 30);
    assert.equal(primary.primary?.sessionId, "ses_current");
    assert.equal(primary.primary?.agent, "observed-agent");
    assert.equal(primary.primary?.model, "runtime/observed-model");
    assert.equal(primary.primary?.state, "running");
    assert.equal(primary.primary?.elapsedSec, 19);
    assert.equal(primary.primary?.activityAgeSec, 2);
    assert.equal(primary.primary?.observationAgeSec, 1);
    assert.equal(unknown.primary?.reference, "inv 1");
    assert.equal(unknown.primary?.agent, null);
    assert.equal(unknown.primary?.model, null);
    assert.equal(unknown.delegation, "unavailable");
    const rendered = snapshotLines(snapshot, "disabled", 20, 120).join("\n");
    assert.match(rendered, /widgets PR #17 \| attempt 2 \| running \[2\/5\] \| 30s elapsed/);
    assert.match(rendered, /Tool test 2s ago \| observed 1s ago/);
    assert.match(rendered, /gadgets PR #28 \| attempt 1/);
    assert.match(rendered, /agent unknown \| model unknown/);
    assert.deepEqual(
      readTerminalSnapshot(store.db, options({ rowLimit: 1 })).rows.map((row) => row.id),
      [other],
    );
    assert.match(snapshotLines(snapshot, "disabled", 9).join("\n"), /\+1 more/);

    store.db
      .prepare("UPDATE opencode_invocations SET actual_model = ? WHERE attempt_id = ?")
      .run("observed-provider/first-model#variant", otherAttempt);
    const initialIdentity = rowById(read().rows, other).primary;
    assert.equal(initialIdentity?.model, "observed-provider/first-model#variant");
    assert.equal(initialIdentity?.state, "unknown");
    assert.equal(initialIdentity?.telemetry, "unavailable");

    const stale = rowById(read(NOW + 2_001).rows, job).primary;
    assert.equal(stale?.telemetry, "stale");
    assert.equal(stale?.state, "unknown");
    assert.equal(
      recordDelegationCoverage(store.db, {
        attemptId: current,
        invocationOrdinal: 1,
        transportState: "unavailable",
        at: iso(NOW + 3_000),
      }).ok,
      true,
    );
    assert.equal(rowById(read(NOW + 3_000).rows, job).primary?.telemetry, "unavailable");
    observe(current, "ses_current", iso(NOW + 15_000));
    assert.equal(
      recordDelegationCoverage(store.db, {
        attemptId: current,
        invocationOrdinal: 1,
        transportState: "ok",
        at: iso(NOW + 15_000),
      }).ok,
      true,
    );
    const resumed = read(NOW + 15_000);
    assert.equal(rowById(resumed.rows, job).primary?.key, primary.primary?.key);
    assert.match(snapshotLines(resumed, "disabled", 20, 120).join("\n"), /no recent activity/);

    addStatusEvent(store, job, "running", iso(NOW + 15_000), current);
    assert.equal(rowById(read(NOW + 15_000).rows, job).stageStep, undefined);
    launch.run(current, 2, "ses_new", iso(NOW + 15_000));
    const replaced = rowById(read(NOW + 15_000).rows, job);
    assert.notEqual(replaced.primary?.key, primary.primary?.key);
    assert.equal(replaced.primary?.sessionId, null);
    assert.equal(replaced.primary?.activityAgeSec, null);
    assert.equal(replaced.stageStep, undefined);
  } finally {
    store.close();
  }
});

test("child observations stay with the verified invocation across cancellation, restart and retry", () => {
  const store = new Store({ dataDir: ".", file: ":memory:" });
  try {
    const repo = addRepo(store, "acme", "widgets");
    const job = addJob(store, repo, "running", { pr: 17 });
    const other = addJob(store, repo, "running", { pr: 28, commentId: 28 });
    const current = addAttempt(store, job, 1);
    const setAttempt = store.db.prepare("UPDATE jobs SET current_attempt = ? WHERE id = ?");
    setAttempt.run(1, job);
    setAttempt.run(1, other);
    addAttempt(store, other, 1);
    const launch = store.db.prepare(
      `INSERT INTO opencode_invocations (attempt_id, invocation_ordinal, status,
       requested_source, parent_session_id) VALUES (?, ?, 'launched', 'default', ?)`,
    );
    const at = iso(NOW);
    const observe = (
      attemptId: number,
      ordinal: number,
      sessionId: string,
      rootSessionId: string,
      child = true,
      active = true,
    ) =>
      assert.ok(
        recordDelegationObservation(store.db, {
          attemptId,
          invocationOrdinal: ordinal,
          sessionId,
          rootSessionId,
          ...(child ? { parentSessionId: rootSessionId, depth: 1 } : { depth: 0 }),
          sourceKind: "session-poll",
          observedAt: at,
          active,
          agent: child ? "worker" : "leader",
          model: "runtime/reported-model",
          sourceCreatedAt: iso(NOW - 10_000),
          sourceUpdatedAt: iso(NOW - 2_000),
        }).ok,
      );
    launch.run(current, 1, "ses_root");
    observe(current, 1, "ses_root", "ses_root", false);
    observe(current, 1, "ses_wrong", "ses_different_root");
    for (let i = 1; i <= 5; i++) observe(current, 1, `ses_child_${i}`, "ses_root", true, i !== 3);
    const read = (now = NOW) => readTerminalSnapshot(store.db, options({ now }));
    const online = read();
    assert.equal(online.activeCount, 2);
    const initial = rowById(online.rows, job);
    const [child] = initial.children ?? [];
    assert.ok(child);
    assert.equal(child.role, "child");
    assert.equal(child.telemetry, "fresh");
    assert.equal(child.agent, "worker");
    assert.equal(child.model, "runtime/reported-model");
    assert.equal(child.elapsedSec, 10);
    assert.equal(child.activityAgeSec, 2);
    assert.deepEqual(
      initial.children?.map((entry) => entry.state),
      ["running", "running", "idle", "running"],
    );
    assert.equal(initial.childOverflow, 1);
    const lines = snapshotLines(online, "disabled", 26, 110).join("\n");
    assert.match(
      lines,
      /widgets PR #17[\s\S]*Parent [a-f0-9]+ \| running[\s\S]*Child [a-f0-9]+ \| running[\s\S]*Child [a-f0-9]+ \| running/,
    );
    assert.match(lines, /1 more session/);

    assert.ok(
      recordDelegationCancellationRequest(store.db, {
        attemptId: current,
        invocationOrdinal: 1,
        sessionId: child.sessionId,
        at,
      }).ok,
    );
    const requested = rowById(read().rows, job).children?.[0];
    assert.equal(requested?.state, "running");
    assert.equal(requested?.cancellationRequested, true);
    const stale = rowById(read(NOW + 2_001).rows, job).children?.[0];
    assert.equal(stale?.telemetry, "stale");
    assert.equal(stale?.state, "unknown");
    assert.ok(markDelegationObservationsUnknownOnRestart(store.db, { at }).ok);
    const restarted = rowById(read().rows, job).children?.[0];
    assert.equal(restarted?.telemetry, "unavailable");
    assert.equal(restarted?.state, "unknown");

    launch.run(current, 2, "ses_root_2");
    observe(current, 2, "ses_root_2", "ses_root_2", false);
    const relaunched = rowById(read().rows, job);
    assert.deepEqual(relaunched.children, []);
    assert.equal(relaunched.primary?.sessionId, "ses_root_2");

    store.db.prepare("UPDATE jobs SET status = 'cancelled' WHERE id = ?").run(job);
    assert.equal(
      read().rows.some((row) => row.id === job),
      false,
    );
    const next = addAttempt(store, job, 2);
    setAttempt.run(2, job);
    store.db.prepare("UPDATE jobs SET status = 'running' WHERE id = ?").run(job);
    launch.run(next, 1, "ses_root");
    observe(next, 1, "ses_root", "ses_root", false);
    observe(next, 1, child.sessionId!, "ses_root");
    const retried = rowById(read().rows, job).children?.[0];
    assert.notEqual(retried?.key, child.key);
    assert.equal(retried?.cancellationRequested, false);
  } finally {
    store.close();
  }
});
