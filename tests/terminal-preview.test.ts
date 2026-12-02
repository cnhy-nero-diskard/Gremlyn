import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  activityPath,
  ActivityRecorder,
  opencodeLineMapper,
  writeActivity,
} from "../src/agent/activity.js";
import {
  MAX_PREVIEW_SNAPSHOT_BYTES,
  PREVIEW_EVENT_LIMIT,
  PREVIEW_INTERVAL_MS,
  PREVIEW_LINE_LIMIT,
  readTerminalPreview,
  TerminalPeek,
} from "../src/terminal/preview.js";
import type { TerminalSession } from "../src/terminal/projection.js";

const parent: TerminalSession = {
  key: "active-parent",
  reference: "abc1234567",
  jobId: 2,
  attemptId: 2,
  invocationOrdinal: 3,
  sessionId: "ses_parent",
  role: "parent",
  agent: null,
  model: null,
  state: "running",
  elapsedSec: 4,
  activityAgeSec: null,
  activityLabel: null,
  observationAgeSec: 0,
  telemetry: "fresh",
  cancellationRequested: false,
};

const other = { ...parent, key: "second-parent", jobId: 3, attemptId: 3, sessionId: "ses_second" };

function block(seq: number, text: string, from = parent) {
  return {
    seq,
    text,
    kind: "tool",
    done: true,
    sessionId: from.sessionId,
    rootSessionId: from.sessionId,
    invocation: from.invocationOrdinal,
    role: "parent",
  };
}

async function fixture(t: TestContext) {
  const dataDir = await mkdtemp(join(tmpdir(), "gremlyn-preview-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  await mkdir(join(dataDir, "output"));
  return {
    dataDir,
    write: (blocks: unknown[], session = parent) =>
      writeFile(activityPath(dataDir, session.attemptId), JSON.stringify({ blocks })),
  };
}

test("the snapshot reader emits fixed labels even when narration repeats a short confidential value", async (t) => {
  const { dataDir, write } = await fixture(t);
  const recorder = new ActivityRecorder(opencodeLineMapper);
  const attribution = {
    sessionId: "ses_parent",
    rootSessionId: "ses_parent",
    invocation: 3,
    role: "parent",
  } as const;
  for (const part of [
    { text: "I noted ZQ7-41B for later." },
    { text: "private user payload", role: "user" },
  ]) {
    recorder.push(JSON.stringify({ type: "text", sessionID: "ses_parent", part }), attribution);
  }
  const captured = recorder.snapshot().blocks;
  assert.equal(captured[0]?.text, "I noted ZQ7-41B for later.");
  assert.equal(captured.length, 1);

  await write([
    ...captured.map((entry) => ({ ...entry, privatePrompt: false })),
    { ...block(2, "read"), invocation: undefined, sessionId: undefined },
    block(3, "read", other),
    { ...block(4, "read"), invocation: 2 },
    {
      ...block(5, "read"),
      sessionId: "ses_child",
      parentSessionId: "ses_parent",
      role: "child",
    },
    { ...block(6, "private reasoning"), kind: "reasoning" },
    { ...block(7, "private tool error"), kind: "result" },
    {
      ...block(8, 'bash\n{"command":"raw tool payload"}'),
      at: "2026-11-30T10:00:09Z",
    },
    {
      ...block(9, "The go-ahead can wait until the middle of the month.\x1b[2J"),
      kind: "text",
      at: "2026-11-30T10:00:01Z",
    },
    block(10, "ZQ7-41B\npassword=fixture-secret"),
  ]);
  const result = await readTerminalPreview(dataDir, parent);
  if (typeof result === "string") assert.fail(result);
  assert.deepEqual(result.events, [
    { seq: 1, line: "Agent update" },
    { seq: 8, line: "Tool bash" },
    { seq: 9, line: "Agent update" },
    { seq: 10, line: "Tool action" },
  ]);
  assert.ok(result.gap);
});

test("missing, oversized, partial or reordered snapshots degrade and a reconnect preserves the safe cursor", async (t) => {
  const { dataDir, write } = await fixture(t);
  const path = activityPath(dataDir, parent.attemptId);
  assert.equal(await readTerminalPreview(dataDir, parent), "unavailable");
  let read: ReturnType<typeof readTerminalPreview> | undefined;
  const peek = new TerminalPeek((session) => (read = readTerminalPreview(dataDir, session)));
  peek.select(parent);
  const refresh = async (at: number) => {
    peek.refresh(parent, at);
    await read;
    await setImmediate();
    return peek.lines(parent, 6);
  };

  await write([block(1, "read"), block(2, "write")]);
  assert.deepEqual(await refresh(0), ["Following #2", "Tool read", "Tool write"]);
  await writeFile(path, '{"blocks":[{"seq":1');
  assert.deepEqual(await refresh(1_000), [
    "Following #2 | Coverage gap",
    "Tool read",
    "Tool write",
  ]);
  await truncate(path, MAX_PREVIEW_SNAPSHOT_BYTES + 1);
  assert.match((await refresh(2_000))[0]!, /Snapshot too large/);
  await write([block(1, "stale snapshot")]);
  assert.match((await refresh(3_000))[0]!, /Coverage gap/);
  await write([block(2, "reordered"), block(1, "invalid")]);
  assert.equal(await readTerminalPreview(dataDir, parent), "unavailable");
  await write([block(1, "read"), block(2, "write"), block(4, "bash")]);
  assert.deepEqual(await refresh(4_000), [
    "Following #4 | Coverage gap",
    "Tool read",
    "Tool write",
    "Tool bash",
  ]);
});

test("ambiguous dropped stream events leave a coverage gap for their invocation", async (t) => {
  const { dataDir } = await fixture(t);
  const recorder = new ActivityRecorder(opencodeLineMapper);
  const push = (text: string, sessionId: unknown, from = parent) =>
    recorder.push(JSON.stringify({ type: "text", sessionID: sessionId, part: { text } }), {
      sessionId: from.sessionId!,
      rootSessionId: from.sessionId!,
      invocation: from.invocationOrdinal!,
      role: "parent",
    });
  push("Verified first output", parent.sessionId);
  writeActivity(dataDir, parent.attemptId, recorder.snapshot());
  push("Foreign payload", "ses_child");
  assert.equal(recorder.hasChanges, false);
  assert.deepEqual(await readTerminalPreview(dataDir, parent), {
    events: [{ seq: 1, line: "Agent update" }],
    firstSeq: 1,
    lastSeq: 1,
    truncated: false,
    gap: false,
  });

  push("Unknown payload", undefined);
  assert.equal(recorder.hasChanges, true);
  const dropped = recorder.snapshot();
  assert.equal(dropped.blocks.length, 1);
  assert.equal(dropped.streamGapInvocation, parent.invocationOrdinal);
  writeActivity(dataDir, parent.attemptId, dropped);
  const trailingGap = readTerminalPreview(dataDir, parent);
  const peek = new TerminalPeek(() => trailingGap);
  peek.select(parent);
  peek.refresh(parent, 0);
  await trailingGap;
  await setImmediate();
  assert.deepEqual(peek.lines(parent, 6), ["Following #1 | Coverage gap", "Agent update"]);
  push("Malformed payload", 42);
  push("Verified second output", parent.sessionId);
  const next = {
    ...parent,
    sessionId: "ses_retry",
    invocationOrdinal: parent.invocationOrdinal! + 1,
  };
  push("Output from retry", next.sessionId, next);
  const resumed = recorder.snapshot();
  assert.deepEqual(
    resumed.blocks.map((block) => block.seq),
    [1, 2, 3],
  );
  assert.doesNotMatch(JSON.stringify(resumed), /payload/i);
  writeActivity(dataDir, parent.attemptId, resumed);

  const result = await readTerminalPreview(dataDir, parent);
  if (typeof result === "string") assert.fail(result);
  assert.equal(result.gap, true);
  assert.deepEqual(
    result.events.map((event) => event.line),
    ["Agent update", "Agent update"],
  );
  const retry = await readTerminalPreview(dataDir, next);
  if (typeof retry === "string") assert.fail(retry);
  assert.equal(retry.gap, false);
});

test("a full tail of identical events visibly advances while following and holds its position while paused", async (t) => {
  const { dataDir, write } = await fixture(t);
  let read: ReturnType<typeof readTerminalPreview> | undefined;
  const peek = new TerminalPeek((session) => (read = readTerminalPreview(dataDir, session)));
  const batchSize = PREVIEW_LINE_LIMIT + 1;
  const events = Array.from({ length: batchSize * 3 }, (_, index) => ({
    ...block(index + 1, "Private narration"),
    kind: "text",
  }));
  const tail = Array<string>(PREVIEW_LINE_LIMIT).fill("Agent update");
  const budget = PREVIEW_LINE_LIMIT + 1;
  const refresh = async (batch: number) => {
    await write(events.slice(0, batch * batchSize));
    peek.refresh(parent, batch * PREVIEW_INTERVAL_MS);
    await read;
    await setImmediate();
    return peek.lines(parent, budget);
  };

  peek.select(parent);
  assert.deepEqual(await refresh(1), [`Following #${batchSize} | Output truncated`, ...tail]);
  assert.deepEqual(await refresh(2), [`Following #${batchSize * 2} | Output truncated`, ...tail]);
  peek.toggleFollow();
  const paused = peek.lines(parent, budget);
  assert.deepEqual(paused, [`Paused #${batchSize * 2} | Output truncated`, ...tail]);
  assert.deepEqual(await refresh(3), paused);
  peek.toggleFollow();
  assert.deepEqual(peek.lines(parent, budget), [
    `Following #${batchSize * 3} | Output truncated`,
    ...tail,
  ]);
});

test("pause pins the selected tail, reports eviction and resumes without replay across sessions", async (t) => {
  const { dataDir, write } = await fixture(t);
  let read: ReturnType<typeof readTerminalPreview> | undefined;
  let reads = 0;
  const peek = new TerminalPeek((session) => {
    reads++;
    return (read = readTerminalPreview(dataDir, session));
  });
  const refresh = async (session: TerminalSession, at: number) => {
    peek.refresh(session, at);
    await read;
    await setImmediate();
    return peek.lines(session, 6);
  };

  const tools = ["read", "write", "bash"];
  const burst = Array.from({ length: PREVIEW_EVENT_LIMIT + 3 }, (_, i) =>
    block(i + 1, tools[i] ?? "test"),
  );
  const pinned = ["Tool read", "Tool write", "Tool bash"];
  await write(burst.slice(0, 3));
  await refresh(parent, 0);
  assert.equal(reads, 0, "collapsed peeks make no reads");
  peek.select(parent);
  assert.deepEqual(await refresh(parent, 0), ["Following #3", ...pinned]);
  peek.toggleFollow();
  await write(burst.slice(0, 4));
  await refresh(parent, 5);
  assert.equal(reads, 1, "keypresses cannot exceed the read cadence");
  assert.deepEqual(await refresh(parent, PREVIEW_INTERVAL_MS), ["Paused #3", ...pinned]);

  for (const evictedCount of [1, 2]) {
    await write(burst.slice(0, PREVIEW_EVENT_LIMIT + evictedCount));
    const partial = await refresh(parent, (evictedCount + 1) * PREVIEW_INTERVAL_MS);
    assert.equal(partial[0], "Paused #3 | Output truncated");
    assert.deepEqual(partial.slice(1), pinned);
  }
  await write(burst);
  const evicted = await refresh(parent, 4 * PREVIEW_INTERVAL_MS);
  assert.match(evicted[0]!, /Paused output evicted/);
  assert.equal(evicted.at(-1), "Tool test");
  peek.toggleFollow();
  assert.match(peek.lines(parent, 6)[0]!, /^Following/);

  await write([block(1, "webfetch", other)], other);
  peek.select(other);
  assert.deepEqual(peek.lines(parent, 6), []);
  assert.deepEqual(await refresh(other, 5 * PREVIEW_INTERVAL_MS), [
    "Following #1",
    "Tool webfetch",
  ]);
  peek.select();
  assert.deepEqual(await refresh(other, 6 * PREVIEW_INTERVAL_MS), []);
});

test("a pending snapshot read is coalesced across refreshes and discarded after selection changes", async (t) => {
  const { dataDir, write } = await fixture(t);
  await write([block(1, "read")]);
  await write([block(1, "test", other)], other);
  let unblock!: () => void;
  const blocked = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  let pending: ReturnType<typeof readTerminalPreview> | undefined;
  const reads: string[] = [];
  const peek = new TerminalPeek((session) => {
    reads.push(session.key);
    return (pending = blocked.then(() => readTerminalPreview(dataDir, session)));
  });
  peek.select(parent);
  peek.refresh(parent, 0);
  peek.select(other);
  for (let i = 1; i <= 100; i++) peek.refresh(other, i * PREVIEW_INTERVAL_MS);
  assert.deepEqual(reads, [parent.key]);
  unblock();
  await pending;
  await setImmediate();
  assert.deepEqual(peek.lines(other, 6), ["Following | Waiting for output"]);
  peek.refresh(other, 101 * PREVIEW_INTERVAL_MS);
  await pending;
  await setImmediate();
  assert.deepEqual(reads, [parent.key, other.key]);
  assert.deepEqual(peek.lines(other, 6), ["Following #1", "Tool test"]);
});

test("changing attribution discards stale preview data even when the selection key stays the same", async () => {
  const unverified = { ...parent, sessionId: null };
  const peek = new TerminalPeek(async () => ({
    events: [{ seq: 1, line: "Formerly verified output" }],
    firstSeq: 1,
    lastSeq: 1,
    truncated: false,
    gap: false,
  }));
  peek.select(parent);
  peek.refresh(parent, 0);
  await setImmediate();
  assert.deepEqual(peek.lines(parent, 6), ["Following #1", "Formerly verified output"]);

  peek.select(unverified);
  assert.equal(peek.open, true);
  assert.deepEqual(peek.lines(unverified, 6), ["Following | Output unavailable"]);
  assert.deepEqual(peek.lines(parent, 6), []);
  peek.select(parent);
  assert.deepEqual(peek.lines(parent, 6), ["Following | Waiting for output"]);
});
