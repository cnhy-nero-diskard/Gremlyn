/**
 * Integration tests for the live delegation observer wired into the resolution
 * orchestrator (tasks 3.1-3.4).
 *
 * These drive the real `ResolutionOrchestrator` through a real git worktree,
 * replacing only the process-spawning seams: a scripted `opencode` executor,
 * the pinned session transport, and the observation sink. The concern here is
 * the orchestration contract:
 *
 * - the root is attached and observed while the parent is still running, and a
 *   final reconcile runs after safety settlement;
 * - each parent invocation gets its own observer/ordinal and root, and a retry
 *   never merges or overwrites the earlier tree;
 * - an observation (sink) failure can never change the job outcome or any
 *   safety record;
 * - the durable-store adapter persists observation rows without writing safety
 *   tables.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import {
  createStoreDelegationSink,
  ResolutionOrchestrator,
} from "../src/orchestrator/resolution.js";
import { DelegationObserver } from "../src/agent/delegation-observer.js";
import { activityToolLabel, writeActivity } from "../src/agent/activity.js";
import type {
  DelegationCoverageRecord,
  DelegationInvocationEnd,
  DelegationInvocationRecord,
  DelegationObservedNode,
  DelegationObservationSink,
} from "../src/agent/delegation-observer.js";
import type { ManagedHttpResult, ManagedSessionHttp } from "../src/agent/managed-sessions.js";
import { FixtureGitHubClient } from "../src/github/fixture.js";
import { createDefaultCommandRegistry } from "../src/ingest/commands.js";
import { Logger } from "../src/log/logger.js";
import { Store } from "../src/store/db.js";
import { reportDelegationGap } from "../src/store/delegation-observations.js";
import { syncRepositories } from "../src/runtime/repositories.js";
import {
  PREVIEW_EVENT_LIMIT,
  PREVIEW_INTERVAL_MS,
  readTerminalChildLifecycle,
  readTerminalPreview,
  TerminalPeek,
} from "../src/terminal/preview.js";
import { readTerminalSnapshot } from "../src/terminal/projection.js";
import type { AgentExecutor, AgentResult, AgentRunOptions, NormalizedEvent } from "../src/types.js";
import { workspacePathFor } from "../src/workspace/worktree.js";
import { createTempRepo, remoteSha } from "./helpers/gitrepo.js";
import { waitFor } from "./helpers/delegation-integration.js";
import { setImmediate } from "node:timers/promises";

/* ------------------------------------------------------------------ *
 * Scripted executor: one run per invocation, distinct session ids
 * ------------------------------------------------------------------ */

interface RunStep {
  sessionId?: string;
  exitCode: number;
  delayMs?: number;
  edit?: Record<string, string>;
}

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

class SequencedOpenCodeExecutor implements AgentExecutor {
  readonly id = "opencode";
  readonly usesSharedCredentials = true;
  readonly honorsRetries = false;
  private index = 0;

  constructor(
    private readonly steps: readonly RunStep[],
    private readonly events: string[],
    private readonly onRunStart?: (onLine: AgentRunOptions["onLine"]) => void,
    private readonly onRunEnd?: (sessionId: string | undefined) => void,
    private readonly runCompletionGate?: Promise<void>,
  ) {}

  async checkVersion(): Promise<void> {}

  additionalEnvironment(): Record<string, string> {
    return {};
  }

  async run(opts: AgentRunOptions): Promise<AgentResult> {
    const step = this.steps[Math.min(this.index, this.steps.length - 1)]!;
    this.index += 1;
    this.events.push(`run:start:${String(this.index)}`);
    this.onRunStart?.(opts.onLine);
    if (step.sessionId !== undefined) {
      opts.onLine?.(JSON.stringify({ type: "session", sessionID: step.sessionId }));
    }
    if (step.delayMs !== undefined) {
      await new Promise<void>((done) => {
        const timer = setTimeout(done, step.delayMs);
        opts.signal.addEventListener("abort", () => {
          clearTimeout(timer);
          done();
        });
      });
    }
    if (this.runCompletionGate !== undefined) await this.runCompletionGate;
    this.onRunEnd?.(step.sessionId);
    if (step.exitCode === 0) {
      for (const [relative, content] of Object.entries(step.edit ?? {})) {
        const absolute = join(opts.cwd, relative);
        mkdirSync(dirname(absolute), { recursive: true });
        writeFileSync(absolute, content, "utf8");
      }
    }
    this.events.push(`run:end:${String(this.index)}`);
    return {
      stdout: "",
      stderr: "",
      exitCode: step.exitCode,
      ...(step.sessionId === undefined ? {} : { sessionId: step.sessionId }),
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      timedOut: false,
    };
  }
}

/* ------------------------------------------------------------------ *
 * Scripted session surface: terminal roots and optional delegated children
 * ------------------------------------------------------------------ */

class RootOnlySessionServer implements ManagedSessionHttp {
  readonly sessions = new Map<
    string,
    { outcome?: "succeeded" | "failed" | "interrupted"; parentId?: string }
  >();
  readonly active = new Set<string>();
  private readonly blockedRecordReads = new Map<
    string,
    {
      consumed: boolean;
      started: () => void;
      startedPromise: Promise<void>;
      released: Promise<void>;
    }
  >();

  addRunning(id: string): void {
    this.sessions.set(id, {});
    this.active.add(id);
  }

  finish(id: string, outcome: "succeeded" | "failed" | "interrupted" = "succeeded"): void {
    this.sessions.set(id, { ...this.sessions.get(id), outcome });
    this.active.delete(id);
  }

  addChild(id: string, parentId: string, running = false): void {
    this.sessions.set(id, running ? { parentId } : { parentId, outcome: "succeeded" });
    if (running) this.active.add(id);
  }

  blockNextRecordRead(id: string): { started: Promise<void>; release: () => void } {
    let started!: () => void;
    let release!: () => void;
    const startedPromise = new Promise<void>((done) => {
      started = done;
    });
    const released = new Promise<void>((done) => {
      release = done;
    });
    this.blockedRecordReads.set(id, {
      consumed: false,
      started,
      startedPromise,
      released,
    });
    return { started: startedPromise, release: () => release() };
  }

  private body(id: string): Record<string, unknown> {
    const session = this.sessions.get(id)!;
    return {
      id,
      location: { directory: this.directory },
      ...(session.parentId === undefined ? {} : { parentID: session.parentId }),
      ...(session.outcome === undefined ? {} : { outcome: session.outcome }),
    };
  }

  constructor(private readonly directory: string) {}

  async get(path: string, query?: Record<string, string>): Promise<ManagedHttpResult> {
    if (path === "/api/session/active") {
      const data: Record<string, unknown> = {};
      for (const id of this.active) data[id] = { type: "running" };
      return { status: 200, body: { data } };
    }
    if (path === "/api/session") {
      const parentId = query?.parentID;
      const children = [...this.sessions.entries()]
        .filter(([, session]) => session.parentId === parentId)
        .map(([id]) => this.body(id));
      return {
        status: 200,
        body: { data: children, cursor: { previous: null, next: null } },
      };
    }
    if (path.endsWith("/message")) return { status: 404, body: undefined };
    const id = path.slice("/api/session/".length);
    if (!this.sessions.has(id)) return { status: 404, body: undefined };
    const blockedRead = this.blockedRecordReads.get(id);
    if (blockedRead !== undefined && !blockedRead.consumed) {
      blockedRead.consumed = true;
      blockedRead.started();
      await blockedRead.released;
    }
    return { status: 200, body: { data: this.body(id) } };
  }

  async post(): Promise<ManagedHttpResult> {
    return { status: 200, body: { interrupted: true } };
  }
}

/* ------------------------------------------------------------------ *
 * Recording sink
 * ------------------------------------------------------------------ */

class EventSink implements DelegationObservationSink {
  constructor(
    private readonly label: string,
    private readonly events: string[],
    private readonly throwing = false,
    private readonly onEnd?: () => void,
  ) {}

  private fail(): void {
    if (this.throwing) throw new Error(`sink ${this.label} failed`);
  }

  begin(record: DelegationInvocationRecord): void {
    this.fail();
    this.events.push(`obs:begin:${this.label}:${String(record.ordinal)}`);
  }
  upsert(node: DelegationObservedNode): void {
    this.fail();
    const cancel = node.cancellationRequested ? ":cancel" : "";
    const presence = node.presence === "missing" ? ":missing" : "";
    this.events.push(
      `obs:upsert:${this.label}:${node.sessionId}:${node.state}${presence}${cancel}`,
    );
  }
  coverage(record: DelegationCoverageRecord): void {
    this.fail();
    this.events.push(`obs:coverage:${this.label}:${record.status}`);
  }
  end(record: DelegationInvocationEnd): void {
    this.fail();
    this.events.push(`obs:end:${this.label}:${String(record.ordinal)}`);
    this.onEnd?.();
  }
}

/* ------------------------------------------------------------------ *
 * Orchestrator fixture
 * ------------------------------------------------------------------ */

async function setup(options: {
  steps: readonly RunStep[];
  retries: number;
  observe: "events" | "throwing" | "store";
  slowChildObservation?: boolean;
  liveChildren?: boolean;
  holdRun?: boolean;
  observeActivity?: (label: string) => void;
}) {
  const gitRepo = await createTempRepo();
  const initialSha = await remoteSha(gitRepo.remotePath, gitRepo.headBranch);
  const dataDir = mkdtempSync(join(tmpdir(), "gremlyn-delegation-"));
  const store = new Store({ dataDir, file: ":memory:" });
  const [repository] = syncRepositories(
    store.db,
    [
      {
        owner: "acme",
        name: "widgets",
        sourcePath: gitRepo.sourcePath,
        workspaceRoot: gitRepo.workspaceRoot,
        agent: "opencode",
        provider: "opencode",
        model: "opencode/fake-model",
        effort: "xhigh",
        enabled: true,
        validationCommands: [],
        allowedModels: ["opencode/fake-model"],
      },
    ],
    30,
  );
  assert.ok(repository);

  const prNumber = 42;
  const workspace = workspacePathFor(gitRepo.workspaceRoot, prNumber);
  const server = new RootOnlySessionServer(workspace);
  const events: string[] = [];
  const observationEnded = createDeferred();
  // Both invocations start running; the executor flips each to terminal right
  // before it returns, so observation sees "running" live and settlement sees
  // a provably quiescent root.
  server.addRunning("ses_root_1");
  server.addRunning("ses_root_2");
  if (options.slowChildObservation || options.liveChildren) {
    server.addChild("ses_child_1", "ses_root_1", options.liveChildren);
    server.addChild("ses_child_2", "ses_root_1", options.liveChildren);
  }
  const blockedChildRead = options.slowChildObservation
    ? server.blockNextRecordRead("ses_child_1")
    : undefined;
  const runCompletionGate =
    options.slowChildObservation || options.liveChildren || options.holdRun
      ? createDeferred()
      : undefined;

  const github = new FixtureGitHubClient({
    login: "gremlyn-bot",
    prs: [
      {
        number: prNumber,
        title: "Delegation integration",
        state: "open",
        merged: false,
        headBranch: gitRepo.headBranch,
        headSha: initialSha,
        headRepoOwner: "acme",
        headRepoName: "widgets",
        baseRepoOwner: "acme",
        baseRepoName: "widgets",
        htmlUrl: "https://example.test/acme/widgets/pull/42",
      },
    ],
    comments: [
      {
        id: 700,
        inReplyToId: null,
        path: "feature.txt",
        diffHunk: "@@ -1 +1 @@",
        body: "Please address this review.",
        authorLogin: "reviewer",
        createdAt: "2026-08-27T00:00:00.000Z",
        prNumber,
      },
      {
        id: 701,
        inReplyToId: 700,
        path: "feature.txt",
        diffHunk: "@@ -1 +1 @@",
        body: "!RESOLVE\nmake the tests pass",
        authorLogin: "developer",
        createdAt: "2026-08-27T00:01:00.000Z",
        prNumber,
      },
    ],
  });

  let onAgentLine: AgentRunOptions["onLine"];
  const executor = new SequencedOpenCodeExecutor(
    options.steps,
    events,
    (onLine) => {
      onAgentLine = onLine;
    },
    (sessionId) => {
      if (sessionId !== undefined) server.finish(sessionId);
      if (options.liveChildren) {
        server.finish("ses_child_1");
        server.finish("ses_child_2");
      }
    },
    runCompletionGate?.promise,
  );

  const logger = new Logger({ level: "error", secrets: ["fixture-secret"], db: store.db });
  const observation = {
    createSink: (input: { attemptId: number; ordinal: number; workspacePath: string }) => {
      if (options.observe === "store") {
        return createStoreDelegationSink(store.db, {
          attemptId: input.attemptId,
          ordinal: input.ordinal,
        });
      }
      const label = `${String(input.attemptId)}/${String(input.ordinal)}`;
      return new EventSink(label, events, options.observe === "throwing", observationEnded.resolve);
    },
    pollIntervalMs: 5,
  };

  const orchestrator = new ResolutionOrchestrator({
    db: store.db,
    dataDir,
    allowedAuthors: ["developer"],
    orchestratorLogin: "gremlyn-bot",
    timeoutSec: 30,
    retries: options.retries,
    github,
    registry: createDefaultCommandRegistry(),
    executors: new Map([["opencode", executor]]),
    logger,
    secrets: ["fixture-secret"],
    concurrency: 2,
    commitAuthor: { name: "Gremlyn", email: "gremlyn@localhost" },
    managedOpenCode: { sessionHttp: () => server },
    delegationObservation: observation,
    observeActivity: (_attemptId, block) =>
      options.observeActivity?.(activityToolLabel(block.text)),
  });
  orchestrator.registerRepository(repository);

  const event: NormalizedEvent = {
    owner: "acme",
    repo: "widgets",
    kind: "review-comment",
    commentId: 701,
    authorLogin: "developer",
    body: "!RESOLVE\nmake the tests pass",
    prNumber,
    observedAt: "2026-08-27T00:01:00.000Z",
  };
  const [queued] = await orchestrator.handleEvent(repository, event);
  assert.ok(queued);
  return {
    store,
    queued,
    events,
    server,
    workspace,
    gitRepo,
    dataDir,
    orchestrator,
    blockedChildRead,
    observationEnded: observationEnded.promise,
    emitAgentLine: (line: string) => {
      assert.ok(onAgentLine);
      onAgentLine(line);
    },
    releaseRun: () => runCompletionGate?.resolve(),
  };
}

/* ------------------------------------------------------------------ *
 * Tests
 * ------------------------------------------------------------------ */

test("observes the root live and reconciles after settlement, per invocation", async () => {
  const data = await setup({
    steps: [
      { sessionId: "ses_root_1", exitCode: 1, delayMs: 40 },
      { sessionId: "ses_root_2", exitCode: 0, delayMs: 40, edit: { "resolved.txt": "done\n" } },
    ],
    retries: 2,
    observe: "events",
  });
  const completed = await data.queued.completed;
  assert.equal(completed.kind, "completed");

  // Each invocation got its own observer ordinal.
  assert.ok(data.events.includes("obs:begin:1/1:1"), "invocation 1 observer started");
  assert.ok(data.events.includes("obs:begin:1/2:2"), "invocation 2 observer started");

  // The root was observed WHILE the parent ran (between run:start and run:end),
  // for both invocations, and each observer saw only its own root.
  const indexOf = (needle: string): number => data.events.indexOf(needle);
  assert.ok(indexOf("obs:upsert:1/1:ses_root_1:running") > indexOf("run:start:1"));
  assert.ok(indexOf("obs:upsert:1/1:ses_root_1:running") < indexOf("run:end:1"));
  assert.ok(indexOf("obs:upsert:1/2:ses_root_2:running") > indexOf("run:start:2"));
  assert.ok(indexOf("obs:upsert:1/2:ses_root_2:running") < indexOf("run:end:2"));
  assert.equal(
    data.events.some((event) => event.includes("1/1:ses_root_2")),
    false,
    "invocation 1 must never observe invocation 2's root",
  );

  // A final reconcile after settlement captured the terminal outcome, and both
  // observers ended.
  assert.ok(data.events.includes("obs:upsert:1/1:ses_root_1:succeeded"));
  assert.ok(data.events.includes("obs:upsert:1/2:ses_root_2:succeeded"));
  assert.ok(data.events.includes("obs:end:1/1:1"));
  assert.ok(data.events.includes("obs:end:1/2:2"));

  // Safety tables are unaffected by observation.
  const childRows = data.store.db
    .prepare("SELECT COUNT(*) AS n FROM managed_child_sessions")
    .get() as { n: number };
  assert.equal(childRows.n, 0);
  data.store.close();
});

test("a slow child observation cannot hold job completion or write after observer end", async () => {
  const data = await setup({
    steps: [{ sessionId: "ses_root_1", exitCode: 0, edit: { "resolved.txt": "done\n" } }],
    retries: 1,
    observe: "events",
    slowChildObservation: true,
  });
  assert.ok(data.blockedChildRead);
  try {
    let startedTimer: ReturnType<typeof setTimeout> | undefined;
    const childReadStarted = await Promise.race([
      data.blockedChildRead.started.then(() => true),
      new Promise<boolean>((resolve) => {
        startedTimer = setTimeout(() => resolve(false), 5_000);
      }),
    ]);
    if (startedTimer !== undefined) clearTimeout(startedTimer);
    assert.ok(
      childReadStarted,
      `the live observer should reach the deliberately blocked child read; events=${JSON.stringify(data.events)}`,
    );
    data.releaseRun();

    // Bound observer teardown itself. Git validation/publication may take
    // longer under full-suite load and says nothing about a blocked read.
    let observerTimer: ReturnType<typeof setTimeout> | undefined;
    const observerEnded = await Promise.race([
      data.observationEnded.then(() => true),
      new Promise<boolean>((resolve) => {
        observerTimer = setTimeout(() => resolve(false), 5_000);
      }),
    ]);
    if (observerTimer !== undefined) clearTimeout(observerTimer);
    assert.ok(observerEnded, "the optional observation read must not hold observer teardown");
    const completion = await data.queued.completed;
    assert.equal(completion.kind, "completed");
    assert.ok(
      data.events.includes("obs:upsert:1/1:ses_child_1:unknown:missing"),
      `unvisited child evidence is downgraded to missing/unknown; events=${JSON.stringify(data.events)}`,
    );
    assert.ok(data.events.includes("obs:upsert:1/1:ses_child_2:unknown:missing"));
    assert.ok(data.events.includes("obs:coverage:1/1:partial"));

    const endIndex = data.events.findIndex((event) => event === "obs:end:1/1:1");
    assert.ok(endIndex >= 0, "the observer must emit its terminal record");
    data.blockedChildRead.release();
    await new Promise<void>((done) => setTimeout(done, 30));
    assert.deepEqual(
      data.events.slice(endIndex + 1).filter((event) => event.startsWith("obs:")),
      [],
      "the late child read must not emit sink output after the terminal record",
    );
  } finally {
    data.releaseRun();
    data.blockedChildRead.release();
    await data.queued.completed;
    data.store.close();
  }
});

test("a throwing observation sink cannot change the job outcome or safety rows", async () => {
  const data = await setup({
    steps: [
      { sessionId: "ses_root_1", exitCode: 0, delayMs: 30, edit: { "resolved.txt": "ok\n" } },
    ],
    retries: 1,
    observe: "throwing",
  });
  const completed = await data.queued.completed;
  assert.equal(completed.kind, "completed");

  // Observation is not a safety record: nothing landed in the safety tables.
  const childRows = data.store.db
    .prepare("SELECT COUNT(*) AS n FROM managed_child_sessions")
    .get() as { n: number };
  assert.equal(childRows.n, 0);
  data.store.close();
});

test("the durable-store adapter persists observation rows without touching safety tables", async () => {
  const data = await setup({
    steps: [
      { sessionId: "ses_root_1", exitCode: 0, delayMs: 30, edit: { "resolved.txt": "ok\n" } },
    ],
    retries: 1,
    observe: "store",
  });
  const completed = await data.queued.completed;
  assert.equal(completed.kind, "completed");

  const nodes = data.store.db
    .prepare(
      `SELECT session_id, root_session_id, last_state FROM delegation_observation_nodes
       ORDER BY session_id`,
    )
    .all() as Array<{ session_id: string; root_session_id: string | null; last_state: string }>;
  assert.equal(nodes.length, 1);
  assert.equal(nodes[0]?.session_id, "ses_root_1");
  assert.equal(nodes[0]?.root_session_id, "ses_root_1");
  assert.equal(nodes[0]?.last_state, "succeeded");

  const coverage = data.store.db
    .prepare("SELECT COUNT(*) AS n FROM delegation_invocation_coverage")
    .get() as { n: number };
  assert.ok(coverage.n >= 1);

  // The observation store never writes the managed child-settlement evidence.
  const childRows = data.store.db
    .prepare("SELECT COUNT(*) AS n FROM managed_child_sessions")
    .get() as { n: number };
  assert.equal(childRows.n, 0);
  data.store.close();
});

test("a quiet agent's last event reaches the terminal before the executor exits", async () => {
  const observed: string[] = [];
  const data = await setup({
    steps: [{ sessionId: "ses_root_1", exitCode: 0, edit: { "resolved.txt": "ok\n" } }],
    retries: 1,
    observe: "store",
    holdRun: true,
    observeActivity: (label) => observed.push(label),
  });
  try {
    const currentSession = () =>
      readTerminalSnapshot(data.store.db, {
        pollIntervalSec: 60,
        readiness: "ready",
        secrets: [],
      }).rows.find((job) => job.id === data.queued.jobId)?.primary;
    await waitFor(() => currentSession()?.telemetry === "fresh", { label: "verified root" });
    const session = currentSession();
    assert.ok(session?.sessionId);
    for (const tool of ["bash", "read"]) {
      data.emitAgentLine(
        JSON.stringify({ type: "tool_use", sessionID: session.sessionId, part: { tool } }),
      );
    }
    assert.deepEqual(observed, ["Tool bash"], "the burst shares the same flush interval");
    await waitFor(() => observed.length === 2, { label: "trailing activity flush" });
    assert.deepEqual(observed, ["Tool bash", "Tool read"]);
    const preview = await readTerminalPreview(data.dataDir, session);
    if (typeof preview === "string") assert.fail(preview);
    assert.deepEqual(
      preview.events.map(({ line }) => line),
      observed,
    );
    assert.ok(!data.events.includes("run:end:1"), "the executor is still quiet and running");
  } finally {
    data.releaseRun();
    await data.queued.completed;
    data.store.close();
  }
});

test("the terminal shows independently observed child lifecycle and known history loss", async () => {
  const data = await setup({
    steps: [{ sessionId: "ses_root_1", exitCode: 0, edit: { "resolved.txt": "ok\n" } }],
    retries: 1,
    observe: "store",
    liveChildren: true,
  });
  try {
    const current = () =>
      readTerminalSnapshot(data.store.db, {
        pollIntervalSec: 60,
        readiness: "ready",
        secrets: [],
      }).rows.find((job) => job.id === data.queued.jobId);
    await waitFor(
      () => current()?.children?.filter((session) => session.state === "running").length === 2,
      "two independently observed live child sessions",
    );
    const job = current();
    const primary = job?.primary;
    const child = job?.children?.[0];
    assert.ok(primary && child);
    assert.equal(child.invocationOrdinal, primary.invocationOrdinal);
    const at = new Date().toISOString();
    writeActivity(data.dataDir, primary.attemptId, {
      iterations: 1,
      toolCalls: 0,
      usage: null,
      updatedAt: at,
      blocks: [
        {
          seq: 1,
          at,
          kind: "text",
          text: "Parent stream only",
          done: true,
          role: "parent",
          sessionId: primary.sessionId!,
          rootSessionId: primary.sessionId!,
          invocation: primary.invocationOrdinal!,
        },
      ],
    });
    const peek = new TerminalPeek(async (session) =>
      readTerminalChildLifecycle(data.store.db, session),
    );
    const previewAt = Date.now();
    peek.select(child);
    peek.refresh(child, previewAt);
    await setImmediate();
    const preview = peek.lines(child, 6).join("\n");
    assert.match(preview, /Output unavailable/);
    assert.match(preview, /Observed running/);
    assert.doesNotMatch(preview, /Agent update|Parent stream only|ses_child/);

    data.store.db
      .prepare(
        `UPDATE delegation_invocation_coverage SET history_partial = 1
         WHERE attempt_id = ? AND invocation_ordinal = ?`,
      )
      .run(child.attemptId, child.invocationOrdinal);
    const fresh = current()?.children?.find((session) => session.key === child.key);
    assert.ok(fresh);
    assert.equal(fresh.telemetry, "fresh");
    const partial = readTerminalChildLifecycle(data.store.db, fresh);
    if (typeof partial === "string") assert.fail(partial);
    assert.ok(partial.events.length > 0 && partial.events.length < PREVIEW_EVENT_LIMIT);
    peek.refresh(fresh, previewAt + PREVIEW_INTERVAL_MS);
    await setImmediate();
    const history = peek.lines(fresh, 6).join("\n");
    assert.match(history, /History truncated/);
    assert.match(history, /Observed running/);
    assert.doesNotMatch(history, /Coverage gap/);

    data.store.db
      .prepare(
        `DELETE FROM delegation_observation_transitions
         WHERE attempt_id = ? AND invocation_ordinal = ? AND session_id = ?`,
      )
      .run(child.attemptId, child.invocationOrdinal, child.sessionId);
    peek.refresh(fresh, previewAt + PREVIEW_INTERVAL_MS * 2);
    await setImmediate();
    const evicted = peek.lines(fresh, 6).join("\n");
    assert.match(evicted, /History truncated/);
    assert.doesNotMatch(evicted, /Observed running|Coverage gap/);

    assert.ok(
      reportDelegationGap(data.store.db, {
        attemptId: child.attemptId,
        invocationOrdinal: child.invocationOrdinal,
        signature: "fixture-gap",
        detail: "Fixture observation gap",
        at: new Date().toISOString(),
      }).ok,
    );
    const gapped = readTerminalChildLifecycle(data.store.db, fresh);
    if (typeof gapped === "string") assert.fail(gapped);
    assert.equal(gapped.gap, true);
  } finally {
    data.releaseRun();
    await data.queued.completed;
    data.store.close();
  }
});

test("the store adapter writes missing evidence without resurrecting a live state", async () => {
  const data = await setup({
    steps: [
      { sessionId: "ses_root_1", exitCode: 0, delayMs: 20, edit: { "resolved.txt": "ok\n" } },
    ],
    retries: 1,
    observe: "events",
  });
  await data.queued.completed;

  const sink = createStoreDelegationSink(data.store.db, {
    attemptId: data.queued.attemptId,
    ordinal: 99,
  });
  const now = Date.now();
  const base = {
    sessionId: "ses_root_1",
    rootSessionId: "ses_root_1",
    depth: 0,
    role: "root" as const,
    identity: { agentId: "reviewer", model: "anthropic/claude" },
    firstObservedAt: now,
    lastObservedAt: now,
    cancellationRequested: false,
  };
  sink.upsert({
    ...base,
    presence: "observed",
    state: "running",
    contradiction: false,
    active: true,
  });

  const running = data.store.db
    .prepare(
      `SELECT last_state, evidence_presence, last_active, actual_agent
       FROM delegation_observation_nodes WHERE invocation_ordinal = 99`,
    )
    .get() as {
    last_state: string;
    evidence_presence: string;
    last_active: number | null;
    actual_agent: string | null;
  };
  assert.equal(running.last_state, "running");
  assert.equal(running.last_active, 1);

  // A failed refresh / vanished session must overwrite the current evidence as
  // `missing`, null out active, and never resurrect the old running state while
  // retaining the identity history.
  sink.upsert({ ...base, presence: "missing", state: "unknown", contradiction: false });

  const missing = data.store.db
    .prepare(
      `SELECT last_state, evidence_presence, last_active, actual_agent
       FROM delegation_observation_nodes WHERE invocation_ordinal = 99`,
    )
    .get() as {
    last_state: string;
    evidence_presence: string;
    last_active: number | null;
    actual_agent: string | null;
  };
  assert.equal(missing.evidence_presence, "missing");
  assert.equal(missing.last_state, "unknown");
  assert.equal(missing.last_active, null);
  assert.equal(missing.actual_agent, "reviewer", "identity history is retained");
  data.store.close();
});

test("a deferred sink upsert cannot write after the invocation end record", async () => {
  const data = await setup({
    steps: [
      {
        sessionId: "ses_root_1",
        exitCode: 0,
        delayMs: 20,
        edit: { "resolved.txt": "done\n" },
      },
    ],
    retries: 1,
    observe: "store",
  });
  await data.queued.completed;

  // Put the fake runtime back in a live state so the delayed write would
  // resurrect `running` if it crossed the terminal sink boundary.
  data.server.addRunning("ses_root_1");
  const attemptId = data.queued.attemptId;
  const ordinal = 99;
  const durableSink = createStoreDelegationSink(data.store.db, { attemptId, ordinal });
  const releaseLateUpsert = createDeferred();
  const lateUpsertStarted = createDeferred();
  const sinkOrder: string[] = [];
  let deferObservedUpsert = true;
  const sink: DelegationObservationSink = {
    begin: (record) => durableSink.begin(record),
    upsert: async (node) => {
      if (node.presence === "observed" && deferObservedUpsert) {
        deferObservedUpsert = false;
        sinkOrder.push("upsert:deferred");
        lateUpsertStarted.resolve();
        await releaseLateUpsert.promise;
        sinkOrder.push("upsert:released");
      } else {
        sinkOrder.push(`upsert:${node.presence}:${node.state}`);
      }
      durableSink.upsert(node);
    },
    coverage: (record) => durableSink.coverage(record),
    end: (record) => {
      durableSink.end(record);
      sinkOrder.push("end");
    },
  };
  const observer = new DelegationObserver({
    attemptId,
    ordinal,
    workspacePath: data.workspace,
    http: data.server,
    sink,
    perCallTimeoutMs: 2_000,
  });
  observer.attachRoot("ses_root_1");

  const round = observer.observeOnce();
  await lateUpsertStarted.promise;
  await observer.finalize();

  const readNode = (): {
    evidence_presence: string;
    last_state: string;
    last_active: number | null;
    observation_generation: number;
  } =>
    data.store.db
      .prepare(
        `SELECT evidence_presence, last_state, last_active, observation_generation
         FROM delegation_observation_nodes
         WHERE attempt_id = ? AND invocation_ordinal = ? AND session_id = 'ses_root_1'`,
      )
      .get(attemptId, ordinal) as {
      evidence_presence: string;
      last_state: string;
      last_active: number | null;
      observation_generation: number;
    };

  const finalized = readNode();
  assert.deepEqual(sinkOrder.slice(-2), ["upsert:missing:unknown", "end"]);
  assert.equal(finalized.evidence_presence, "missing");
  assert.equal(finalized.last_state, "unknown");
  assert.equal(finalized.last_active, null);

  // The already-invoked async sink call now resumes after `end`. Its attempt to
  // write the old running snapshot is fenced by the durable adapter.
  releaseLateUpsert.resolve();
  await round;
  assert.deepEqual(sinkOrder.slice(-2), ["end", "upsert:released"]);
  assert.deepEqual(readNode(), finalized, "late evidence cannot change durable state");

  observer.dispose();
  data.store.close();
});

test("a cancellation request is observed without stopping observation", async () => {
  const data = await setup({
    steps: [{ sessionId: "ses_root_1", exitCode: 0, delayMs: 500 }],
    retries: 1,
    observe: "events",
  });

  // Wait until the root has been observed running, then request cancellation.
  const deadline = Date.now() + 3_000;
  while (
    Date.now() < deadline &&
    !data.events.some((event) => event.includes("ses_root_1:running"))
  ) {
    await new Promise<void>((done) => setTimeout(done, 5));
  }
  assert.ok(
    data.events.some((event) => event.includes("ses_root_1:running")),
    "the root must be observed running before cancellation",
  );
  assert.equal(data.orchestrator.cancel(data.queued.jobId), true);
  await data.queued.completed.catch(() => undefined);

  // Observation kept running and recorded the request independently of outcome.
  assert.ok(
    data.events.some((event) => event.endsWith(":cancel")),
    "the cancellation request must be observed",
  );
  const job = data.store.db
    .prepare("SELECT status FROM jobs WHERE id = ?")
    .get(data.queued.jobId) as { status: string };
  assert.equal(job.status, "cancelled");
  data.store.close();
});

test("the store adapter does not reopen reconciled historical gaps on a healthy poll", async () => {
  const data = await setup({
    steps: [
      { sessionId: "ses_root_1", exitCode: 0, delayMs: 20, edit: { "resolved.txt": "ok\n" } },
    ],
    retries: 1,
    observe: "events",
  });
  await data.queued.completed;
  const attemptId = data.queued.attemptId;

  const sink = createStoreDelegationSink(data.store.db, { attemptId, ordinal: 77 });
  const countOpen = (): number =>
    (
      data.store.db
        .prepare(
          `SELECT COUNT(*) AS n FROM delegation_observation_gaps
           WHERE attempt_id = ? AND invocation_ordinal = 77 AND closed_at IS NULL`,
        )
        .get(attemptId) as { n: number }
    ).n;
  const countAll = (): number =>
    (
      data.store.db
        .prepare(
          `SELECT COUNT(*) AS n FROM delegation_observation_gaps
           WHERE attempt_id = ? AND invocation_ordinal = 77`,
        )
        .get(attemptId) as { n: number }
    ).n;

  const base: DelegationCoverageRecord = {
    attemptId,
    ordinal: 77,
    observedAt: Date.now(),
    status: "partial",
    partial: true,
    gaps: ["transport-error"],
    currentGaps: ["transport-error"],
    nodeCount: 0,
    truncated: false,
    transport: "polling",
  };
  sink.coverage(base);
  assert.equal(countOpen(), 1, "the current round's gap is opened");

  // A healthy round has NO current gaps but still carries the historical gap in
  // `gaps`. It must close the open gap without reopening it.
  const healthy: DelegationCoverageRecord = {
    ...base,
    status: "healthy",
    partial: false,
    currentGaps: [],
  };
  sink.coverage(healthy);
  assert.equal(countOpen(), 0, "a healthy poll reconciles the open gap");
  const rowsAfterHealthy = countAll();
  assert.equal(rowsAfterHealthy, 1);

  // A SECOND healthy poll must not reopen the reconciled historical gap (the
  // regression this guards: iterating cumulative `gaps` did exactly that).
  sink.coverage({ ...healthy, observedAt: base.observedAt + 1_000 });
  assert.equal(countOpen(), 0);
  assert.equal(countAll(), rowsAfterHealthy, "no gap row may be reopened or duplicated");
  data.store.close();
});
