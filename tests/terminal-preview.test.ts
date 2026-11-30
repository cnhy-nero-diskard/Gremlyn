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
import { createPromptExcerptDetector } from "../src/agent/prompt.js";
import {
  MAX_PREVIEW_SNAPSHOT_BYTES,
  PREVIEW_EVENT_LIMIT,
  PREVIEW_INTERVAL_MS,
  PREVIEW_LINE_WIDTH,
  readTerminalPreview,
  TerminalPeek,
} from "../src/terminal/preview.js";
import type { TerminalSession } from "../src/terminal/projection.js";

const parent: TerminalSession = {
  key: "active-parent",
  reference: "abc1234567",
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

const other = { ...parent, key: "second-parent", attemptId: 3, sessionId: "ses_second" };

function block(seq: number, text: string, from = parent) {
  return {
    seq,
    text,
    kind: "text",
    done: true,
    privatePrompt: false,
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

test("the snapshot reader keeps ordered, attributable and approved preview content only", async (t) => {
  const { dataDir, write } = await fixture(t);
  const detectPromptExcerpt = createPromptExcerptDetector(
    "Review instructions:\nThe internal migration deadline is December 15. Do not publish it.",
  );
  const recorder = new ActivityRecorder(opencodeLineMapper, undefined, detectPromptExcerpt);
  assert.equal(detectPromptExcerpt("December 15"), true);
  assert.equal(detectPromptExcerpt("\x1b[2JEdited three unit tests."), true);
  assert.equal(detectPromptExcerpt("Edited three unit tests."), false);
  const attribution = {
    sessionId: "ses_parent",
    rootSessionId: "ses_parent",
    invocation: 3,
    role: "parent",
  } as const;
  for (const part of [
    { text: "I will proceed given that the INTERNAL migration\n deadline is December 15." },
    { text: "private user payload", role: "user" },
  ]) {
    recorder.push(JSON.stringify({ type: "text", sessionID: "ses_parent", part }), attribution);
  }
  const captured = recorder.snapshot().blocks;
  assert.equal(captured[0]?.privatePrompt, true);
  assert.equal(captured.length, 1);

  await write([
    ...captured,
    { ...block(2, "unverified output"), invocation: undefined, sessionId: undefined },
    block(3, "other attempt output", other),
    { ...block(4, "prior invocation output"), invocation: 2 },
    {
      ...block(5, "child output"),
      sessionId: "ses_child",
      parentSessionId: "ses_parent",
      role: "child",
    },
    { ...block(6, "private reasoning"), kind: "reasoning" },
    { ...block(7, "private tool error"), kind: "result" },
    {
      ...block(8, 'bash\n{"command":"raw tool payload"}'),
      kind: "tool",
      at: "2026-11-30T10:00:09Z",
    },
    {
      ...block(
        9,
        "Secrets fixture-known password='fixture-assignment' sk-abcdefghijklmno123456 https://abc:xyz@example.test/.",
      ),
      at: "2026-11-30T10:00:01Z",
    },
    block(10, "user: private prompt marker"),
    block(11, "OK\x1b[2J\x07 \x9d0;hidden title\x9c\x1bPskip graphic\x1b\\ safe"),
    block(12, "x".repeat(1_000)),
    { ...block(13, "legacy unscreened narration"), privatePrompt: undefined },
  ]);
  const result = await readTerminalPreview(dataDir, parent, ["fixture-known"]);
  assert.equal(typeof result, "object");
  if (typeof result === "string") assert.fail(result);
  assert.deepEqual(
    result.events.map(({ seq }) => seq),
    [8, 9, 11, 12],
  );
  assert.equal(result.events[0]?.line, "Tool bash");
  const joined = result.events.map(({ line }) => line).join(" ");
  assert.doesNotMatch(
    joined,
    /private|migration|December|unscreened|raw tool payload|fixture-known|fixture-assignment|sk-abcdefgh|abc:xyz|hidden title|skip graphic/i,
  );
  assert.match(joined, /OK safe/);
  assert.match(joined, /Secrets \[redacted\] password=\[redacted\]/);
  assert.ok(
    result.events.every(({ line }) => line.length <= PREVIEW_LINE_WIDTH && /^[ -~]*$/.test(line)),
  );
  assert.ok(result.truncated);
  assert.ok(result.gap);
});

test("missing, oversized, partial or reordered snapshots degrade and a reconnect preserves the safe cursor", async (t) => {
  const { dataDir, write } = await fixture(t);
  const path = activityPath(dataDir, parent.attemptId);
  assert.equal(await readTerminalPreview(dataDir, parent, []), "unavailable");
  let read: ReturnType<typeof readTerminalPreview> | undefined;
  const peek = new TerminalPeek((session) => (read = readTerminalPreview(dataDir, session, [])));
  peek.select(parent);
  const refresh = async (at: number) => {
    peek.refresh(parent, at);
    await read;
    await setImmediate();
    return peek.lines(parent, 6);
  };

  await write([block(1, "first fixture output"), block(2, "second fixture output")]);
  assert.deepEqual(await refresh(0), [
    "Following",
    "first fixture output",
    "second fixture output",
  ]);
  await writeFile(path, '{"blocks":[{"seq":1');
  assert.deepEqual(await refresh(1_000), [
    "Following | Coverage gap",
    "first fixture output",
    "second fixture output",
  ]);
  await truncate(path, MAX_PREVIEW_SNAPSHOT_BYTES + 1);
  assert.match((await refresh(2_000))[0]!, /Snapshot too large/);
  await write([block(1, "stale snapshot")]);
  assert.match((await refresh(3_000))[0]!, /Coverage gap/);
  await write([block(2, "reordered"), block(1, "invalid")]);
  assert.equal(await readTerminalPreview(dataDir, parent, []), "unavailable");
  await write([
    block(1, "first fixture output"),
    block(2, "second fixture output"),
    block(4, "new fixture output"),
  ]);
  assert.deepEqual(await refresh(4_000), [
    "Following | Coverage gap",
    "first fixture output",
    "second fixture output",
    "new fixture output",
  ]);
});

test("ambiguous dropped stream events leave a coverage gap for their invocation", async (t) => {
  const { dataDir } = await fixture(t);
  const recorder = new ActivityRecorder(
    opencodeLineMapper,
    undefined,
    createPromptExcerptDetector("Handle review feedback."),
  );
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
  assert.deepEqual(await readTerminalPreview(dataDir, parent, []), {
    events: [{ seq: 1, line: "Verified first output" }],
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
  const trailingGap = readTerminalPreview(dataDir, parent, []);
  const peek = new TerminalPeek(() => trailingGap);
  peek.select(parent);
  peek.refresh(parent, 0);
  await trailingGap;
  await setImmediate();
  assert.deepEqual(peek.lines(parent, 6), ["Following | Coverage gap", "Verified first output"]);
  push("Malformed payload", 42);
  push("Verified second output", parent.sessionId);
  const next = { ...parent, sessionId: "ses_retry", invocationOrdinal: parent.invocationOrdinal! + 1 };
  push("Output from retry", next.sessionId, next);
  const resumed = recorder.snapshot();
  assert.deepEqual(resumed.blocks.map((block) => block.seq), [1, 2, 3]);
  assert.doesNotMatch(JSON.stringify(resumed), /payload/i);
  writeActivity(dataDir, parent.attemptId, resumed);

  const result = await readTerminalPreview(dataDir, parent, []);
  if (typeof result === "string") assert.fail(result);
  assert.equal(result.gap, true);
  assert.deepEqual(
    result.events.map((event) => event.line),
    ["Verified first output", "Verified second output"],
  );
  const retry = await readTerminalPreview(dataDir, next, []);
  if (typeof retry === "string") assert.fail(retry);
  assert.equal(retry.gap, false);
});

test("pause pins the selected tail, reports eviction and resumes without replay across sessions", async (t) => {
  const { dataDir, write } = await fixture(t);
  let read: ReturnType<typeof readTerminalPreview> | undefined;
  let reads = 0;
  const peek = new TerminalPeek((session) => {
    reads++;
    return (read = readTerminalPreview(dataDir, session, []));
  });
  const refresh = async (session: TerminalSession, at: number) => {
    peek.refresh(session, at);
    await read;
    await setImmediate();
    return peek.lines(session, 6);
  };

  const burst = Array.from({ length: PREVIEW_EVENT_LIMIT + 3 }, (_, i) =>
    block(i + 1, `event ${i + 1}`),
  );
  const pinned = ["event 1", "event 2", "event 3"];
  await write(burst.slice(0, 3));
  await refresh(parent, 0);
  assert.equal(reads, 0, "collapsed peeks make no reads");
  peek.select(parent);
  assert.deepEqual(await refresh(parent, 0), ["Following", ...pinned]);
  peek.toggleFollow();
  await write(burst.slice(0, 4));
  await refresh(parent, 5);
  assert.equal(reads, 1, "keypresses cannot exceed the read cadence");
  assert.deepEqual(await refresh(parent, PREVIEW_INTERVAL_MS), ["Paused", ...pinned]);

  for (const evictedCount of [1, 2]) {
    await write(burst.slice(0, PREVIEW_EVENT_LIMIT + evictedCount));
    const partial = await refresh(parent, (evictedCount + 1) * PREVIEW_INTERVAL_MS);
    assert.equal(partial[0], "Paused | Output truncated");
    assert.deepEqual(partial.slice(1), pinned);
  }
  await write(burst);
  const evicted = await refresh(parent, 4 * PREVIEW_INTERVAL_MS);
  assert.match(evicted[0]!, /Paused output evicted/);
  assert.match(evicted.at(-1)!, new RegExp(`event ${burst.length}$`));
  peek.toggleFollow();
  assert.match(peek.lines(parent, 6)[0]!, /^Following/);

  await write([block(1, "second session only", other)], other);
  peek.select(other);
  assert.deepEqual(peek.lines(parent, 6), []);
  assert.deepEqual(await refresh(other, 5 * PREVIEW_INTERVAL_MS), [
    "Following",
    "second session only",
  ]);
  peek.select();
  assert.deepEqual(await refresh(other, 6 * PREVIEW_INTERVAL_MS), []);
});

test("a pending snapshot read is coalesced across refreshes and discarded after selection changes", async (t) => {
  const { dataDir, write } = await fixture(t);
  await write([block(1, "first session output")]);
  await write([block(1, "second session output", other)], other);
  let unblock!: () => void;
  const blocked = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  let pending: ReturnType<typeof readTerminalPreview> | undefined;
  const reads: string[] = [];
  const peek = new TerminalPeek((session) => {
    reads.push(session.key);
    return (pending = blocked.then(() => readTerminalPreview(dataDir, session, [])));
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
  assert.deepEqual(peek.lines(other, 6), ["Following", "second session output"]);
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
  assert.deepEqual(peek.lines(parent, 6), ["Following", "Formerly verified output"]);

  peek.select(unverified);
  assert.equal(peek.open, true);
  assert.deepEqual(peek.lines(unverified, 6), ["Following | Output unavailable"]);
  assert.deepEqual(peek.lines(parent, 6), []);
  peek.select(parent);
  assert.deepEqual(peek.lines(parent, 6), ["Following | Waiting for output"]);
});
