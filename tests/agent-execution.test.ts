import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ClineExecutor, AgentVersionError } from "../src/agent/cline.js";
import type { ProcessRunner } from "../src/agent/launcher.js";
import { buildAgentEnvironment } from "../src/agent/environment.js";
import { writeAgentOutput } from "../src/agent/output.js";
import {
  buildConflictResolutionPrompt,
  buildResolutionPrompt,
  CONFLICT_END,
  CONFLICT_START,
  CONTEXT_END,
  CONTEXT_START,
  INHERITED_FAILURE_END,
  INHERITED_FAILURE_START,
  ORCHESTRATOR_STATUS_MARKER,
  RESOLUTION_INSTRUCTIONS,
  RESOLUTION_PREAMBLE,
} from "../src/agent/prompt.js";
import { reconstructReviewContext } from "../src/context/review.js";
import { FixtureGitHubClient } from "../src/github/fixture.js";
import type { AgentRunOptions } from "../src/types.js";

function fixture(): FixtureGitHubClient {
  return new FixtureGitHubClient({
    login: "gremlyn-bot",
    prs: [
      {
        number: 12,
        title: "Do not run $(malicious)",
        state: "open",
        merged: false,
        headBranch: "feature/review",
        headSha: "abc123",
        headRepoOwner: "acme",
        headRepoName: "widgets",
        baseRepoOwner: "acme",
        baseRepoName: "widgets",
        htmlUrl: "https://example.test/acme/widgets/pull/12",
      },
    ],
    comments: [
      {
        id: 100,
        inReplyToId: null,
        path: "src/widget.ts",
        diffHunk: "@@ -1 +1 @@\n-old\n+new",
        body: "Please preserve the old contract.",
        authorLogin: "reviewer",
        createdAt: "2026-01-01T00:00:00.000Z",
        prNumber: 12,
      },
      {
        id: 101,
        inReplyToId: 100,
        path: "src/widget.ts",
        diffHunk: "@@ -1 +1 @@\n-old\n+new",
        body: "!RESOLVE\n`$(touch nope)` & echo bad",
        authorLogin: "developer",
        createdAt: "2026-01-01T00:01:00.000Z",
        prNumber: 12,
      },
    ],
  });
}

test("review context contains the ordered thread and anchored hunk without a full diff", async () => {
  const github = fixture();
  const context = await reconstructReviewContext(github, {
    owner: "acme",
    repo: "widgets",
    prNumber: 12,
    triggeringCommentId: 101,
  });

  assert.equal(context.filePath, "src/widget.ts");
  assert.equal(context.diffHunk, "@@ -1 +1 @@\n-old\n+new");
  assert.deepEqual(
    context.thread.map((comment) => comment.id),
    [100, 101],
  );
  assert.equal("fullDiff" in context, false);
});

test("prompt assembly is deterministic and confines GitHub text to the context region", async () => {
  const context = await reconstructReviewContext(fixture(), {
    owner: "acme",
    repo: "widgets",
    prNumber: 12,
    triggeringCommentId: 101,
    agentInstructions: "Use the repository test command.",
  });
  const first = buildResolutionPrompt(context);
  const second = buildResolutionPrompt(context);
  assert.equal(first, second);
  assert.equal(first.startsWith("-"), false);
  assert.ok(first.startsWith(RESOLUTION_PREAMBLE));
  assert.ok(first.endsWith(RESOLUTION_INSTRUCTIONS));
  const start = first.indexOf(CONTEXT_START);
  const end = first.indexOf(CONTEXT_END);
  const malicious = first.indexOf("$(touch nope)");
  assert.ok(start >= 0 && malicious > start && malicious < end);
  assert.ok(first.indexOf(context.prTitle) < end);
  assert.ok(first.indexOf("Use the repository test command.") > end);
});

test("conflict prompts delimit conflicting paths and hunks and forbid publishing", async () => {
  const review = await reconstructReviewContext(fixture(), {
    owner: "acme",
    repo: "widgets",
    prNumber: 12,
    triggeringCommentId: 101,
  });
  const prompt = buildConflictResolutionPrompt(review, {
    entries: ["UU conflicting.txt"],
    hunks: `@@@ -1,1 -1,1 +1,1 @@@\n+${CONFLICT_END}`,
  });
  const start = prompt.indexOf(CONFLICT_START);
  const end = prompt.lastIndexOf(CONFLICT_END);
  assert.match(prompt.slice(start, end), /\| UU conflicting\.txt[\s\S]*\| @@@/);
  assert.ok(prompt.slice(start, end).includes(`| +${CONFLICT_END}`));
  assert.match(prompt.slice(end), /Preserve both.*Do not .*`git commit` or `git push`/);
});

test("orchestrator-authored thread comments are marked as historical status", async () => {
  const context = await reconstructReviewContext(fixture(), {
    owner: "acme",
    repo: "widgets",
    prNumber: 12,
    triggeringCommentId: 101,
  });
  context.thread.splice(1, 0, {
    id: 99,
    authorLogin: "Gremlyn-Bot",
    body: "Resolved in commit old-sha.",
    createdAt: "2026-01-01T00:00:30.000Z",
  });
  const prompt = buildResolutionPrompt(context, "gremlyn-bot");
  const marker = prompt.indexOf(ORCHESTRATOR_STATUS_MARKER);
  const status = prompt.indexOf("Resolved in commit old-sha.");
  assert.ok(marker >= 0 && marker < status);
  assert.ok(marker > prompt.indexOf(CONTEXT_START) && status < prompt.indexOf(CONTEXT_END));
});

function options(root: string, overrides: Partial<AgentRunOptions> = {}): AgentRunOptions {
  return {
    cwd: join(root, "workspace"),
    model: "provider/model",
    provider: "provider",
    effort: "xhigh",
    prompt: `${CONTEXT_START}\nfix "this"; $(never-run) & echo nope`,
    env: { PATH: "test-path" },
    timeoutSec: 45,
    retries: 2,
    dataDir: join(root, "attempt-data"),
    signal: new AbortController().signal,
    ...overrides,
  };
}

test("Cline executor passes prompt and controls as argv with no worktree flag", async () => {
  const calls: Parameters<ProcessRunner>[] = [];
  const runner: ProcessRunner = (binary, args, runOptions) => {
    calls.push([binary, args, runOptions]);
    return Promise.resolve({
      stdout: '{"sessionId":"session-7"}',
      stderr: "",
      exitCode: 0,
      timedOut: false,
      isCanceled: false,
    });
  };
  const root = mkdtempSync(join(tmpdir(), "gremlyn-cline-"));
  const opts = options(root);
  const result = await new ClineExecutor("cline-test", runner).run(opts);

  assert.equal(calls.length, 1);
  const [binary, args, runOptions] = calls[0]!;
  assert.equal(binary, "cline-test");
  assert.equal(args.at(-2), "--");
  assert.equal(args.at(-1), opts.prompt);
  assert.equal(args[args.indexOf("-c") + 1], opts.cwd);
  assert.equal(args[args.indexOf("--thinking") + 1], "xhigh");
  assert.equal(args[args.indexOf("--data-dir") + 1], opts.dataDir);
  assert.equal(args[args.indexOf("--retries") + 1], "2");
  assert.equal(args.includes("--worktree"), false);
  assert.equal(runOptions.cwd, opts.cwd);
  assert.equal(runOptions.timeoutMs, 45_000);
  assert.equal(result.sessionId, "session-7");
});

test("Cline omits the CLI and process timeout when no limit is configured", async () => {
  let passedArgs: readonly string[] = [];
  let passedTimeout: number | undefined;
  const runner: ProcessRunner = (_binary, args, runOptions) => {
    passedArgs = args;
    passedTimeout = runOptions.timeoutMs;
    return Promise.resolve({
      stdout: "",
      stderr: "",
      exitCode: 0,
      timedOut: false,
      isCanceled: false,
    });
  };
  await new ClineExecutor("cline-test", runner).run(
    options(mkdtempSync(join(tmpdir(), "gremlyn-cline-")), { timeoutSec: undefined }),
  );
  assert.equal(passedArgs.includes("-t"), false);
  assert.equal(passedTimeout, undefined);
});

test("Cline receives an absolute data dir when its cwd differs from Gremlyn's", async () => {
  let passedDataDir: string | undefined;
  const runner: ProcessRunner = (_binary, args) => {
    passedDataDir = args[args.indexOf("--data-dir") + 1];
    return Promise.resolve({
      stdout: "",
      stderr: "",
      exitCode: 0,
      timedOut: false,
      isCanceled: false,
    });
  };
  const relativeDataDir = join(".gremlyn", "attempts", "7");
  await new ClineExecutor("cline-test", runner).run(
    options(mkdtempSync(join(tmpdir(), "gremlyn-cline-")), { dataDir: relativeDataDir }),
  );
  assert.equal(passedDataDir, resolve(relativeDataDir));
});

test("attempt data directories remain distinct across concurrent invocations", async () => {
  const dataDirs: string[] = [];
  const runner: ProcessRunner = (_binary, args) => {
    dataDirs.push(args[args.indexOf("--data-dir") + 1]!);
    return Promise.resolve({
      stdout: "",
      stderr: "",
      exitCode: 0,
      timedOut: false,
      isCanceled: false,
    });
  };
  const root = mkdtempSync(join(tmpdir(), "gremlyn-cline-"));
  const executor = new ClineExecutor("cline", runner);
  await Promise.all([
    executor.run(options(root, { dataDir: join(root, "attempt-1") })),
    executor.run(options(root, { dataDir: join(root, "attempt-2") })),
  ]);
  assert.deepEqual(new Set(dataDirs), new Set([join(root, "attempt-1"), join(root, "attempt-2")]));
});

test("agent environment is allowlist-built and excludes the GitHub token", () => {
  const env = buildAgentEnvironment({
    PATH: "safe",
    TEMP: "temp",
    GREMLYN_GITHUB_TOKEN: "top-secret",
    UNRELATED_SECRET: "also-secret",
  });
  assert.deepEqual(env, { PATH: "safe", TEMP: "temp" });
});

test("timeout, cancellation, and non-zero output remain observable", async () => {
  const root = mkdtempSync(join(tmpdir(), "gremlyn-cline-"));
  const controller = new AbortController();
  const runner: ProcessRunner = (_binary, _args, runOptions) => {
    assert.equal(runOptions.signal, controller.signal);
    assert.equal(runOptions.timeoutMs, 45_000);
    return Promise.resolve({
      stdout: "partial output",
      stderr: "agent failed",
      exitCode: 9,
      timedOut: true,
      isCanceled: true,
    });
  };
  const result = await new ClineExecutor("cline", runner).run(
    options(root, { signal: controller.signal }),
  );
  assert.equal(result.exitCode, 9);
  assert.equal(result.timedOut, true);

  const outputRef = writeAgentOutput(root, 77, result);
  const retained = JSON.parse(readFileSync(outputRef, "utf8")) as Record<string, unknown>;
  assert.equal(retained.stdout, "partial output");
  assert.equal(retained.stderr, "agent failed");
  assert.equal(retained.exitCode, 9);
  assert.equal(retained.timedOut, true);
});

test("Cline version mismatch fails as a startup configuration error", async () => {
  const runner: ProcessRunner = () =>
    Promise.resolve({
      stdout: "cline 4.0.0",
      stderr: "",
      exitCode: 0,
      timedOut: false,
      isCanceled: false,
    });
  const executor = new ClineExecutor("cline", runner);
  await assert.rejects(() => executor.checkVersion({}), AgentVersionError);
});

test("an inherited validation failure is delimited as data outside the review context", async () => {
  const context = await reconstructReviewContext(fixture(), {
    owner: "acme",
    repo: "widgets",
    prNumber: 12,
    triggeringCommentId: 101,
  });
  const prompt = buildResolutionPrompt(context, "gremlyn-bot", {
    command: ["npm", "run", "check"],
    exitCode: 2,
    output: "AssertionError: expected 1 to equal 2",
  });

  assert.match(prompt, /npm run check/);
  assert.match(prompt, /exit code 2/);
  assert.match(prompt, /AssertionError: expected 1 to equal 2/);
  // Build output is data, not instruction, and not GitHub text either: it gets
  // its own delimiters after the review context closes.
  const start = prompt.indexOf(INHERITED_FAILURE_START);
  assert.ok(start > prompt.indexOf(CONTEXT_END), "the section must follow the review context");
  assert.ok(prompt.indexOf(INHERITED_FAILURE_END) > start);
  assert.ok(
    prompt.indexOf(RESOLUTION_INSTRUCTIONS) > prompt.indexOf(INHERITED_FAILURE_END),
    "the fixed instructions stay last",
  );
});

test("inherited validation output is truncated from the head, keeping the failing tail", async () => {
  const context = await reconstructReviewContext(fixture(), {
    owner: "acme",
    repo: "widgets",
    prNumber: 12,
    triggeringCommentId: 101,
  });
  // A Gradle run's worth of up-to-date task lines, with the failure at the end
  // where it always is.
  const output = `${"> Task :app:someTask UP-TO-DATE\n".repeat(2000)}FAILURE: 2 tests failed`;
  const prompt = buildResolutionPrompt(context, "gremlyn-bot", {
    command: ["gradlew.bat", "test"],
    exitCode: 1,
    output,
  });

  assert.match(prompt, /FAILURE: 2 tests failed/, "the tail is the part that says what broke");
  assert.match(prompt, /earlier characters omitted/, "the elision is stated, not silent");
  assert.ok(prompt.length < output.length, "the whole log is not carried");
});

test("no inherited-failure section is emitted when nothing was inherited", async () => {
  const context = await reconstructReviewContext(fixture(), {
    owner: "acme",
    repo: "widgets",
    prNumber: 12,
    triggeringCommentId: 101,
  });
  const prompt = buildResolutionPrompt(context, "gremlyn-bot");
  assert.ok(!prompt.includes(INHERITED_FAILURE_START));
  assert.doesNotMatch(prompt, /already contains uncommitted edits/);
});
