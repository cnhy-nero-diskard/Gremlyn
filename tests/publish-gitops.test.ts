import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  commitAll,
  commitIndex,
  isNonFastForwardPush,
  mergeRemoteHead,
  pushHead,
  recoveryMergeMessage,
} from "../src/publish/gitops.js";
import { publishIfEligible } from "../src/publish/policy.js";
import { JobStore } from "../src/store/jobs.js";
import { Store } from "../src/store/db.js";
import { prepareWorkspace } from "../src/workspace/worktree.js";
import { runValidationCommands } from "../src/validate/runner.js";
import {
  git,
  headSha,
  isAncestor,
  mergeInProgress,
  statusEntries,
  unmergedEntries,
} from "../src/workspace/gitops.js";
import { createTempRepo, pushCommit, remoteSha } from "./helpers/gitrepo.js";

const AUTHOR = { name: "Human Developer", email: "developer@example.com" };

function createValidationAttempt(dataDir: string): { store: Store; attemptId: number } {
  const store = new Store({ dataDir, file: ":memory:" });
  const repoId = Number(
    store.db
      .prepare(
        `INSERT INTO repositories
           (owner, name, source_path, workspace_root, agent, model, provider, effort)
         VALUES ('acme', 'widgets', 'source', 'workspaces', 'fake', 'model', 'provider', 'xhigh')`,
      )
      .run().lastInsertRowid,
  );
  const jobs = new JobStore(store.db);
  const created = jobs.createJob({
    repoId,
    prNumber: 1,
    commentId: 10,
    command: "RESOLVE",
    threadId: "9",
    authorLogin: "developer",
    observedAt: new Date().toISOString(),
  });
  assert.equal(created.kind, "created");
  if (created.kind !== "created") throw new Error("job not created");
  const attempt = jobs.createAttempt({
    jobId: created.jobId,
    agent: "fake",
    model: "model",
    provider: "provider",
    effort: "xhigh",
  });
  return { store, attemptId: attempt.attemptId };
}

test("commit and non-force push land on the PR head branch without rewriting history", async () => {
  const repo = await createTempRepo();
  const baseSha = await remoteSha(repo.remotePath, repo.headBranch);
  const prepared = await prepareWorkspace({
    sourcePath: repo.sourcePath,
    workspaceRoot: repo.workspaceRoot,
    prNumber: 42,
    headBranch: repo.headBranch,
    headSha: baseSha,
  });

  writeFileSync(join(prepared.path, "resolution.txt"), "agent fix\n", "utf8");
  const commitSha = await commitAll(
    prepared.path,
    "Resolve review feedback (comment 1001)",
    AUTHOR,
  );
  assert.ok(commitSha, "expected a commit");

  await pushHead(prepared.path, repo.headBranch);

  // The commit landed on the remote branch...
  const remoteAfter = await remoteSha(repo.remotePath, repo.headBranch);
  assert.equal(remoteAfter, commitSha);
  const attribution = await git(["show", "-s", "--format=%an <%ae>", remoteAfter], {
    cwd: prepared.path,
  });
  assert.equal(attribution.stdout, `${AUTHOR.name} <${AUTHOR.email}>`);
  // ...and history was extended, not rewritten: the old head is an ancestor.
  assert.equal(await isAncestor(repo.sourcePath, baseSha, remoteAfter), true);
});

test("commitAll returns null when the workspace has no modifications", async () => {
  const repo = await createTempRepo();
  const sha = await remoteSha(repo.remotePath, repo.headBranch);
  const prepared = await prepareWorkspace({
    sourcePath: repo.sourcePath,
    workspaceRoot: repo.workspaceRoot,
    prNumber: 43,
    headBranch: repo.headBranch,
    headSha: sha,
  });
  const commitSha = await commitAll(prepared.path, "nothing to do", AUTHOR);
  assert.equal(commitSha, null);
});

test("mergeRemoteHead integrates a moved PR head and preserves both commits", async () => {
  const repo = await createTempRepo();
  const baseSha = await remoteSha(repo.remotePath, repo.headBranch);
  const { path: cwd } = await prepareWorkspace({
    sourcePath: repo.sourcePath,
    workspaceRoot: repo.workspaceRoot,
    prNumber: 45,
    headBranch: repo.headBranch,
    headSha: baseSha,
  });
  writeFileSync(join(cwd, "resolution.txt"), "agent fix\n");
  const resolutionSha = await commitAll(cwd, "agent work", AUTHOR);
  const otherClone = join(repo.root, "other-clone");
  await git(["clone", "--branch", repo.headBranch, repo.remotePath, otherClone]);
  const movedSha = await pushCommit(
    otherClone,
    repo.headBranch,
    "feature.txt",
    "updated feature\n",
    "update feature",
  );

  assert.deepEqual(await mergeRemoteHead(cwd, repo.headBranch, baseSha, 1001, AUTHOR), {
    remoteHeadSha: movedSha,
    state: "merged",
  });
  assert.equal(await headSha(cwd), resolutionSha);
  await commitIndex(cwd, recoveryMergeMessage(movedSha, 1001), AUTHOR);
  assert.equal(
    (await git(["show", "-s", "--format=%P%n%s%n%an <%ae>"], { cwd })).stdout,
    `${resolutionSha} ${movedSha}\nMerge remote head ${movedSha} into resolution (comment 1001)\n${AUTHOR.name} <${AUTHOR.email}>`,
  );
  assert.equal(readFileSync(join(cwd, "feature.txt"), "utf8"), "updated feature\n");
  assert.equal(readFileSync(join(cwd, "resolution.txt"), "utf8"), "agent fix\n");
  await pushHead(cwd, repo.headBranch);
  assert.equal(await remoteSha(repo.remotePath, repo.headBranch), await headSha(cwd));
});

test("a rejected push surfaces as an error and no force-push is attempted", async () => {
  const repo = await createTempRepo();
  const baseSha = await remoteSha(repo.remotePath, repo.headBranch);
  const prepared = await prepareWorkspace({
    sourcePath: repo.sourcePath,
    workspaceRoot: repo.workspaceRoot,
    prNumber: 44,
    headBranch: repo.headBranch,
    headSha: baseSha,
  });
  writeFileSync(join(prepared.path, "resolution.txt"), "agent fix\n", "utf8");
  await commitAll(prepared.path, "agent work", AUTHOR);

  // Move the remote head forward so the push is rejected as non-fast-forward.
  const otherClone = join(repo.root, "other-clone");
  await git(["clone", "--branch", repo.headBranch, repo.remotePath, otherClone]);
  const newerSha = await pushCommit(
    otherClone,
    repo.headBranch,
    "racing.txt",
    "racing commit\n",
    "racing commit",
  );

  await assert.rejects(pushHead(prepared.path, repo.headBranch), isNonFastForwardPush);

  // The remote head is the racing commit, unchanged — no rewrite happened.
  assert.equal(await remoteSha(repo.remotePath, repo.headBranch), newerSha);
  assert.equal((await headSha(prepared.path)) !== newerSha, true);
});

async function preparePublication(prNumber: number) {
  const repo = await createTempRepo();
  const base = await remoteSha(repo.remotePath, repo.headBranch);
  return preparePublicationAt(repo, prNumber, base);
}

async function preparePublicationAt(
  repo: Awaited<ReturnType<typeof createTempRepo>>,
  prNumber: number,
  base: string,
  seedFiles?: readonly string[],
) {
  const { path: cwd } = await prepareWorkspace({
    sourcePath: repo.sourcePath,
    workspaceRoot: repo.workspaceRoot,
    prNumber,
    headBranch: repo.headBranch,
    headSha: base,
    ...(seedFiles === undefined ? {} : { seedFiles }),
  });
  return {
    repo,
    cwd,
    input: {
      workspacePath: cwd,
      headBranch: repo.headBranch,
      commentId: 1001,
      attemptId: prNumber,
      author: AUTHOR,
      signal: new AbortController().signal,
      facts: {
        agent: { exitCode: 0, timedOut: false },
        inspection: { ok: true as const, modified: true, branch: repo.headBranch },
        validation: { succeeded: true },
        expectedHeadSha: base,
        currentHeadSha: base,
        prOpen: true,
      },
    },
  };
}

async function createDivergentHead(repo: Awaited<ReturnType<typeof createTempRepo>>) {
  const replacement = join(repo.root, "divergent-clone");
  await git(["clone", "--branch", repo.headBranch, repo.remotePath, replacement]);
  await git(["checkout", "--orphan", "replacement"], { cwd: replacement });
  await git(["rm", "-rf", "--", "."], { cwd: replacement });
  writeFileSync(join(replacement, "replacement.txt"), "unrelated history\n");
  await git(["add", "-A"], { cwd: replacement });
  await git(
    [
      "-c",
      `user.name=${AUTHOR.name}`,
      "-c",
      `user.email=${AUTHOR.email}`,
      "commit",
      "-m",
      "replacement",
    ],
    { cwd: replacement },
  );
  await git(["push", "--force", "origin", `HEAD:refs/heads/${repo.headBranch}`], {
    cwd: replacement,
  });
  return headSha(replacement);
}

async function assertRemoteRewriteRejected(
  repo: Awaited<ReturnType<typeof createTempRepo>>,
  prNumber: number,
  expectedHead: string,
  probedHead: string,
  finalHead: string,
  rewriteAfterProbe = false,
) {
  const { cwd, input } = await preparePublicationAt(repo, prNumber, expectedHead);
  writeFileSync(join(cwd, "resolution.txt"), "agent fix\n");
  await git(["update-ref", `refs/heads/${repo.headBranch}`, probedHead], {
    cwd: repo.remotePath,
  });
  let historyChangeReported = false;
  const result = await publishIfEligible({
    ...input,
    facts: { ...input.facts, currentHeadSha: probedHead },
    revalidate: async () => assert.fail("rewritten remote history must not be validated"),
    onRecovery: (event) => {
      if (event === "merge started" && rewriteAfterProbe) {
        execFileSync("git", ["update-ref", `refs/heads/${repo.headBranch}`, finalHead], {
          cwd: repo.remotePath,
        });
      }
      if (event === "head history changed") historyChangeReported = true;
    },
  });

  assert.deepEqual(result, { kind: "blocked", reason: "head-changed" });
  assert.equal(historyChangeReported, true);
  assert.equal(await remoteSha(repo.remotePath, repo.headBranch), finalHead);
  assert.equal((await git(["rev-parse", "HEAD^"], { cwd })).stdout.trim(), expectedHead);
  assert.equal((await git(["show", "HEAD:resolution.txt"], { cwd })).stdout, "agent fix");
  assert.equal(await mergeInProgress(cwd), false);
}

test("recovery refuses a PR head reset to an ancestor", async () => {
  const repo = await createTempRepo();
  const ancestor = await remoteSha(repo.remotePath, repo.headBranch);
  const expectedHead = await pushCommit(
    repo.sourcePath,
    repo.headBranch,
    "later.txt",
    "later commit\n",
    "later commit",
  );
  await assertRemoteRewriteRejected(repo, 48, expectedHead, ancestor, ancestor);
});

test("recovery refuses a divergent PR head replacement", async () => {
  const repo = await createTempRepo();
  const expectedHead = await remoteSha(repo.remotePath, repo.headBranch);
  const replacement = await createDivergentHead(repo);
  await assertRemoteRewriteRejected(repo, 49, expectedHead, replacement, replacement);
});

test("recovery rechecks fetched history when the head is rewritten after the probe", async () => {
  const repo = await createTempRepo();
  const ancestor = await remoteSha(repo.remotePath, repo.headBranch);
  const expectedHead = await pushCommit(
    repo.sourcePath,
    repo.headBranch,
    "later.txt",
    "later commit\n",
    "later commit",
  );
  const probeClone = join(repo.root, "probe-clone");
  await git(["clone", "--branch", repo.headBranch, repo.remotePath, probeClone]);
  const probedHead = await pushCommit(
    probeClone,
    repo.headBranch,
    "newer.txt",
    "newer commit\n",
    "newer commit",
  );
  await assertRemoteRewriteRejected(repo, 50, expectedHead, probedHead, ancestor, true);
});

test("a PR closed during normal candidate validation is not pushed", async () => {
  const { repo, cwd, input } = await preparePublication(63);
  writeFileSync(join(cwd, "resolution.txt"), "agent fix\n");
  let prOpen = true;

  const result = await publishIfEligible({
    ...input,
    isPrOpen: async () => prOpen,
    revalidate: async (_pendingMerge, candidatePath) => {
      assert.ok(candidatePath);
      prOpen = false;
      return undefined;
    },
  });

  assert.deepEqual(result, { kind: "blocked", reason: "pull-request-closed" });
  assert.equal(await remoteSha(repo.remotePath, repo.headBranch), input.facts.expectedHeadSha);
});

test("a non-fast-forward push stays non-force and stops after two retry pushes", async () => {
  const { repo, cwd, input } = await preparePublication(46);
  writeFileSync(join(cwd, "resolution.txt"), "agent fix\n");
  const otherClone = join(repo.root, "other-clone");
  const staleRead = join(repo.root, "stale-read.git");
  await git(["clone", "--branch", repo.headBranch, repo.remotePath, otherClone]);
  await git(["clone", "--bare", repo.remotePath, staleRead]);
  // The first live check sees the old head; the push endpoint already sees the race.
  await git(["config", "remote.origin.url", staleRead], { cwd });
  await git(["config", "remote.origin.pushurl", repo.remotePath], { cwd });
  const advance = (round: number) => {
    const command = (...args: string[]) =>
      execFileSync("git", args, { cwd: otherClone, stdio: "ignore" });
    writeFileSync(join(otherClone, "race.txt"), `move ${round}\n`);
    command("add", "--", "race.txt");
    command(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      `move ${round}`,
    );
    command("push", "origin", repo.headBranch);
  };
  advance(1);
  const retries: number[] = [];
  const result = await publishIfEligible({
    ...input,
    revalidate: async () => undefined,
    onRecovery: (event, { round, reason }) => {
      assert.equal(reason, "push-rejected");
      if (event === "merge started" && round === 2) {
        execFileSync("git", ["config", "remote.origin.url", repo.remotePath], { cwd });
      }
      if (event === "retry push") {
        retries.push(round);
        advance(round);
      }
    },
  });
  assert.deepEqual(result, { kind: "blocked", reason: "push-rejected" });
  assert.deepEqual(retries, [2, 3]);
  const remote = await remoteSha(repo.remotePath, repo.headBranch);
  assert.equal(remote, await headSha(otherClone));
  await assert.rejects(git(["show", `${remote}:resolution.txt`], { cwd: otherClone }));
});

test("a deleted branch during the initial push cannot be recreated", async () => {
  const { repo, cwd, input } = await preparePublication(51);
  writeFileSync(join(cwd, "resolution.txt"), "agent fix\n");
  const receivePack = join(repo.root, "delete-on-receive-pack.sh");
  writeFileSync(
    receivePack,
    `#!/bin/sh\ngit --git-dir="$1" update-ref -d refs/heads/${repo.headBranch}\nexec git receive-pack "$@"\n`,
    { mode: 0o755 },
  );
  await git(["config", "remote.origin.receivepack", receivePack], { cwd });

  const result = await publishIfEligible({
    ...input,
    revalidate: async (_pendingMerge, candidatePath) => {
      assert.ok(candidatePath);
      return undefined;
    },
  });

  assert.deepEqual(result, { kind: "blocked", reason: "target-branch-deleted" });
  await assert.rejects(remoteSha(repo.remotePath, repo.headBranch));
  assert.equal((await git(["show", "HEAD:resolution.txt"], { cwd })).stdout, "agent fix");
});

test("a branch deleted between recovery probe and retry push is not recreated", async () => {
  const { repo, cwd, input } = await preparePublication(52);
  writeFileSync(join(cwd, "resolution.txt"), "agent fix\n");
  const movedSha = await pushCommit(
    repo.sourcePath,
    repo.headBranch,
    "concurrent.txt",
    "remote update\n",
    "remote update",
  );
  let deleted = false;
  const result = await publishIfEligible({
    ...input,
    facts: { ...input.facts, currentHeadSha: movedSha },
    revalidate: async () => undefined,
    onRecovery: (event) => {
      if (event === "retry push") {
        execFileSync("git", ["update-ref", "-d", `refs/heads/${repo.headBranch}`], {
          cwd: repo.remotePath,
        });
        deleted = true;
      }
    },
  });

  assert.deepEqual(result, { kind: "blocked", reason: "target-branch-deleted" });
  assert.equal(deleted, true);
  await assert.rejects(remoteSha(repo.remotePath, repo.headBranch));
  assert.equal(await isAncestor(cwd, movedSha, await headSha(cwd)), true);
});

test("a receive-side ref race is recovered only after observing the advanced head", async () => {
  const { repo, cwd, input } = await preparePublication(55);
  writeFileSync(join(cwd, "resolution.txt"), "agent fix\n");
  const raceClone = join(repo.root, "race-clone");
  await git(["clone", "--branch", repo.headBranch, repo.remotePath, raceClone]);
  writeFileSync(join(raceClone, "race.txt"), "receiver advanced\n");
  await git(["add", "race.txt"], { cwd: raceClone });
  await git(
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "receiver advance",
    ],
    { cwd: raceClone },
  );
  const racedSha = await headSha(raceClone);
  await git(["push", "origin", `HEAD:refs/heads/race-object`], { cwd: raceClone });
  const hooks = join(repo.root, "receive-hooks");
  mkdirSync(hooks);
  const marker = join(repo.root, "receive-hook-ran");
  writeFileSync(
    join(hooks, "pre-receive"),
    `#!/bin/sh\nif [ ! -e '${marker}' ]; then git_dir=$(git rev-parse --git-dir); printf '%s\\n' '${racedSha}' > "$git_dir/refs/heads/${repo.headBranch}"; touch '${marker}'; fi\n`,
    { mode: 0o755 },
  );
  await git(["--git-dir", repo.remotePath, "config", "core.hooksPath", hooks]);

  const revalidationModes: boolean[] = [];
  const result = await publishIfEligible({
    ...input,
    revalidate: async (pendingMerge, candidatePath) => {
      assert.ok(candidatePath);
      revalidationModes.push(pendingMerge);
      return undefined;
    },
  });

  assert.deepEqual(result, {
    kind: "published",
    commitSha: await headSha(cwd),
    recovered: true,
  });
  assert.deepEqual(revalidationModes, [false, true]);
  assert.equal(await remoteSha(repo.remotePath, repo.headBranch), await headSha(cwd));
  assert.equal((await git(["show", "HEAD:race.txt"], { cwd })).stdout, "receiver advanced");
});

test("a genuine pre-receive hook rejection remains terminal", async () => {
  const { repo, cwd, input } = await preparePublication(58);
  writeFileSync(join(cwd, "resolution.txt"), "agent fix\n");
  const hooks = join(repo.root, "rejecting-hooks");
  mkdirSync(hooks);
  writeFileSync(join(hooks, "pre-receive"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  await git(["--git-dir", repo.remotePath, "config", "core.hooksPath", hooks]);
  let recoveryStarted = false;

  await assert.rejects(
    publishIfEligible({
      ...input,
      revalidate: async () => undefined,
      onRecovery: (event) => {
        if (event === "merge started") recoveryStarted = true;
      },
    }),
    (error: unknown) => {
      assert.equal(isNonFastForwardPush(error), false);
      return true;
    },
  );

  assert.equal(recoveryStarted, false);
  assert.equal(await remoteSha(repo.remotePath, repo.headBranch), input.facts.expectedHeadSha);
});

test("candidate checkout hooks cannot substitute a different tracked tree", async () => {
  const { repo, cwd, input } = await preparePublication(59);
  writeFileSync(join(cwd, "resolution.txt"), "resolution\n");
  const hook = join(repo.sourcePath, ".git", "hooks", "post-checkout");
  const hookMarker = join(repo.root, "post-checkout-ran");
  writeFileSync(
    hook,
    `#!/bin/sh\ntouch '${hookMarker}'\nprintf 'generated version\\n' > feature.txt\n`,
    { mode: 0o755 },
  );

  const result = await publishIfEligible({
    ...input,
    revalidate: async (_pendingMerge, candidatePath) => {
      assert.ok(candidatePath);
      const validatorWouldPass =
        readFileSync(join(candidatePath, "feature.txt"), "utf8") === "generated version\n";
      return validatorWouldPass ? undefined : "validation-failed";
    },
  });

  assert.deepEqual(result, { kind: "blocked", reason: "validation-failed" });
  assert.equal(existsSync(hookMarker), false);
  assert.equal(readFileSync(join(cwd, "feature.txt"), "utf8"), "feature work\n");
  assert.equal(await remoteSha(repo.remotePath, repo.headBranch), input.facts.expectedHeadSha);
});

test("a successful validator command that edits tracked source cannot publish", async () => {
  const { repo, cwd, input } = await preparePublication(60);
  writeFileSync(join(cwd, "resolution.txt"), "resolution\n");
  const calls: string[] = [];
  const { store, attemptId } = createValidationAttempt(repo.root);
  let validationSucceeded: boolean | undefined;

  const result = await publishIfEligible({
    ...input,
    attemptId,
    revalidate: async (_pendingMerge, candidatePath, verifyCandidate) => {
      assert.ok(candidatePath);
      assert.ok(verifyCandidate);
      const validation = await runValidationCommands({
        commands: [["rewrite-source"], ["must-not-run"]],
        cwd: candidatePath,
        dataDir: repo.root,
        attemptId,
        db: store.db,
        verifyCandidate,
        runner: async (executable) => {
          calls.push(executable);
          writeFileSync(join(candidatePath, "feature.txt"), "rewritten by validation\n");
          return { stdout: "", stderr: "", exitCode: 0 };
        },
      });
      validationSucceeded = validation.succeeded;
      return validation.succeeded ? undefined : "validation-failed";
    },
  });

  assert.deepEqual(result, { kind: "blocked", reason: "validation-failed" });
  assert.equal(validationSucceeded, false);
  assert.deepEqual(calls, ["rewrite-source"]);
  assert.equal(readFileSync(join(cwd, "feature.txt"), "utf8"), "feature work\n");
  assert.equal(await remoteSha(repo.remotePath, repo.headBranch), input.facts.expectedHeadSha);
  const run = store.db
    .prepare("SELECT exit_code, output_ref FROM validation_runs WHERE attempt_id = ?")
    .get(attemptId) as { exit_code: number; output_ref: string };
  assert.equal(run.exit_code, 1, "integrity failure is persisted as a validation failure");
  const artifact = JSON.parse(readFileSync(run.output_ref, "utf8")) as {
    exitCode: number;
    validationFailure: { kind: string; synthetic: boolean; diagnostic: string };
  };
  assert.equal(artifact.exitCode, 0, "the command's actual exit code remains available");
  assert.equal(artifact.validationFailure.kind, "candidate-integrity");
  assert.equal(artifact.validationFailure.synthetic, true);
  assert.match(artifact.validationFailure.diagnostic, /rewrite-source/);
  assert.match(artifact.validationFailure.diagnostic, /tracked files changed/);
  assert.equal(await headSha(cwd), input.facts.expectedHeadSha);
  const retainedCommit = (
    await git(["rev-parse", `refs/gremlyn/retained-attempts/${attemptId}`], { cwd })
  ).stdout.trim();
  assert.equal(
    (await git(["rev-parse", `${retainedCommit}^`], { cwd })).stdout.trim(),
    input.facts.expectedHeadSha,
  );
  store.close();
});

test("same-head validation retry preserves a force-added ignored-only candidate", async () => {
  const repo = await createTempRepo();
  const base = await pushCommit(
    repo.sourcePath,
    repo.headBranch,
    ".gitignore",
    "generated/required.ts\n",
    "ignore generated fixture",
  );
  const { cwd, input } = await preparePublicationAt(repo, 71, base);
  mkdirSync(join(cwd, "generated"));
  writeFileSync(join(cwd, "generated", "required.ts"), "export const required = true;\n");
  await git(["add", "-f", "generated/required.ts"], { cwd });
  assert.deepEqual(await statusEntries(cwd), ["A  generated/required.ts"]);

  const { store, attemptId } = createValidationAttempt(repo.root);
  const validate = async (
    candidatePath: string,
    verifyCandidate: () => Promise<boolean>,
    exitCode: number,
  ) =>
    runValidationCommands({
      commands: [["fixture-check"]],
      cwd: candidatePath,
      dataDir: repo.root,
      attemptId,
      db: store.db,
      verifyCandidate,
      runner: async () => ({ stdout: "fixture output", stderr: "", exitCode }),
    });

  const failed = await publishIfEligible({
    ...input,
    attemptId,
    revalidate: async (_pendingMerge, candidatePath, verifyCandidate) => {
      assert.ok(candidatePath);
      assert.ok(verifyCandidate);
      assert.equal(
        readFileSync(join(candidatePath, "generated", "required.ts"), "utf8"),
        "export const required = true;\n",
      );
      const validation = await validate(candidatePath, verifyCandidate, 1);
      return validation.succeeded ? undefined : "validation-failed";
    },
  });

  assert.deepEqual(failed, { kind: "blocked", reason: "validation-failed" });
  assert.equal(await headSha(cwd), base);
  assert.equal(await remoteSha(repo.remotePath, repo.headBranch), base);
  assert.deepEqual(await statusEntries(cwd), ["A  generated/required.ts"]);
  const retainedCommit = (
    await git(["rev-parse", `refs/gremlyn/retained-attempts/${attemptId}`], { cwd })
  ).stdout.trim();
  assert.equal((await git(["rev-parse", `${retainedCommit}^`], { cwd })).stdout.trim(), base);

  const retried = await publishIfEligible({
    ...input,
    attemptId,
    revalidate: async (_pendingMerge, candidatePath, verifyCandidate) => {
      assert.ok(candidatePath);
      assert.ok(verifyCandidate);
      assert.equal(
        readFileSync(join(candidatePath, "generated", "required.ts"), "utf8"),
        "export const required = true;\n",
      );
      const validation = await validate(candidatePath, verifyCandidate, 0);
      return validation.succeeded ? undefined : "validation-failed";
    },
  });

  assert.equal(retried.kind, "published");
  if (retried.kind !== "published") throw new Error("expected the validated retry to publish");
  assert.equal(await remoteSha(repo.remotePath, repo.headBranch), retried.commitSha);
  assert.equal(
    (await git(["show", `${retried.commitSha}:generated/required.ts`], { cwd })).stdout,
    "export const required = true;",
  );
  store.close();
});

test("candidate dependencies are copied, portable, and isolated on success and failure", async () => {
  for (const exitCode of [0, 1]) {
    const repo = await createTempRepo();
    const base = await pushCommit(
      repo.sourcePath,
      repo.headBranch,
      ".gitignore",
      "node_modules/\n",
      "ignore dependencies",
    );
    const prNumber = exitCode === 0 ? 61 : 62;
    const { cwd, input } = await preparePublicationAt(repo, prNumber, base);
    const sourceDependency = join(cwd, "node_modules", "fixture", "index.js");
    mkdirSync(join(cwd, "node_modules", "fixture"), { recursive: true });
    writeFileSync(sourceDependency, "original dependency\n");
    writeFileSync(join(cwd, "resolution.txt"), "resolution\n");

    const result = await publishIfEligible({
      ...input,
      revalidate: async (_pendingMerge, candidatePath, verifyCandidate) => {
        assert.ok(candidatePath);
        assert.ok(verifyCandidate);
        const candidateDependencies = join(candidatePath, "node_modules");
        assert.equal(lstatSync(candidateDependencies).isSymbolicLink(), false);
        const candidateDependency = join(candidateDependencies, "fixture", "index.js");
        assert.equal(readFileSync(candidateDependency, "utf8"), "original dependency\n");
        const validation = await runValidationCommands({
          commands: [["modify-dependency"]],
          cwd: candidatePath,
          dataDir: repo.root,
          attemptId: prNumber,
          verifyCandidate,
          runner: async () => {
            writeFileSync(candidateDependency, "changed dependency\n");
            return { stdout: "", stderr: "", exitCode };
          },
        });
        return validation.succeeded ? undefined : "validation-failed";
      },
    });

    assert.equal(readFileSync(sourceDependency, "utf8"), "original dependency\n");
    if (exitCode === 0) {
      assert.equal(result.kind, "published");
    } else {
      assert.deepEqual(result, { kind: "blocked", reason: "validation-failed" });
      assert.equal(await remoteSha(repo.remotePath, repo.headBranch), base);
    }
  }
});

test("recovery exhaustion keeps the merge and unmerged entries intact", async () => {
  const { repo, cwd, input } = await preparePublication(47);
  const movedSha = await pushCommit(
    repo.sourcePath,
    repo.headBranch,
    "feature.txt",
    "incoming\n",
    "race",
  );
  writeFileSync(join(cwd, "feature.txt"), "review fix\n");
  const rounds: number[] = [];
  const result = await publishIfEligible({
    ...input,
    revalidate: async () => assert.fail("unresolved conflicts must not be validated"),
    resolveConflict: async ({ round }) => {
      rounds.push(round);
      return false;
    },
  });
  assert.deepEqual(result, { kind: "blocked", reason: "head-changed" });
  assert.deepEqual(rounds, [1, 2, 3]);
  assert.equal(await mergeInProgress(cwd), true);
  assert.deepEqual(await unmergedEntries(cwd), ["UU feature.txt"]);
  assert.match(
    readFileSync(join(cwd, "feature.txt"), "utf8"),
    /<<<<<<< HEAD[\s\S]*review fix[\s\S]*incoming/,
  );
  assert.equal(await remoteSha(repo.remotePath, repo.headBranch), movedSha);
});

test("a commit hook cannot change the tree after recovery validation", async () => {
  const { repo, cwd, input } = await preparePublication(54);
  writeFileSync(join(cwd, "resolution.txt"), "agent fix\n");
  const movedSha = await pushCommit(
    repo.sourcePath,
    repo.headBranch,
    "concurrent.txt",
    "remote update\n",
    "remote update",
  );
  const hooks = join(repo.root, "hooks");
  mkdirSync(hooks);
  writeFileSync(
    join(hooks, "pre-commit"),
    "#!/bin/sh\nprintf 'hook changed\\n' > feature.txt\ngit add feature.txt\n",
    { mode: 0o755 },
  );
  let validatedTree: string | undefined;
  const result = await publishIfEligible({
    ...input,
    facts: { ...input.facts, currentHeadSha: movedSha },
    revalidate: async (pendingMerge, candidatePath) => {
      assert.equal(pendingMerge, true);
      assert.ok(candidatePath);
      validatedTree = (await git(["write-tree"], { cwd: candidatePath })).stdout.trim();
      return undefined;
    },
    onRecovery: (event) => {
      if (event === "merge completed") {
        execFileSync("git", ["config", "core.hooksPath", hooks], { cwd });
      }
    },
  });

  assert.deepEqual(result, { kind: "blocked", reason: "workspace-invalid" });
  assert.ok(validatedTree);
  assert.notEqual((await git(["rev-parse", "HEAD^{tree}"], { cwd })).stdout.trim(), validatedTree);
  assert.equal(await remoteSha(repo.remotePath, repo.headBranch), movedSha);
});

test("a validator cannot consume an untracked helper outside the candidate tree", async () => {
  const { repo, cwd, input } = await preparePublication(53);
  const movedSha = await pushCommit(
    repo.sourcePath,
    repo.headBranch,
    "concurrent.txt",
    "remote update\n",
    "remote update",
  );
  writeFileSync(join(cwd, "resolution.txt"), 'import "./helper.js";\n');

  const result = await publishIfEligible({
    ...input,
    facts: { ...input.facts, currentHeadSha: movedSha },
    revalidate: async (_pendingMerge, candidatePath) => {
      assert.ok(candidatePath);
      assert.match(readFileSync(join(candidatePath, "resolution.txt"), "utf8"), /helper\.js/u);
      assert.equal(existsSync(join(candidatePath, "helper.js")), false);
      try {
        readFileSync(join(candidatePath, "helper.js"), "utf8");
        unlinkSync(join(candidatePath, "helper.js"));
        return undefined;
      } catch {
        return "validation-failed";
      }
    },
    onRecovery: (event) => {
      if (event === "merge completed") {
        writeFileSync(join(cwd, "helper.js"), "export const helper = true;\n");
      }
    },
  });

  assert.deepEqual(result, { kind: "blocked", reason: "validation-failed" });
  assert.equal(await mergeInProgress(cwd), true);
  assert.equal(existsSync(join(cwd, "helper.js")), true);
  assert.equal(
    (await statusEntries(cwd)).some((entry) => entry.startsWith("?? helper.js")),
    true,
  );
  assert.equal(await remoteSha(repo.remotePath, repo.headBranch), movedSha);
});

test("an ignored source helper is absent from isolated recovery validation", async () => {
  const repo = await createTempRepo();
  const base = await pushCommit(
    repo.sourcePath,
    repo.headBranch,
    ".gitignore",
    "helper.js\n",
    "ignore local helper",
  );
  const { cwd, input } = await preparePublicationAt(repo, 56, base);
  const movedSha = await pushCommit(
    repo.sourcePath,
    repo.headBranch,
    "concurrent.txt",
    "remote update\n",
    "remote update",
  );
  writeFileSync(join(cwd, "resolution.txt"), 'import "./helper.js";\n');
  writeFileSync(join(cwd, "helper.js"), "export const helper = true;\n");

  const result = await publishIfEligible({
    ...input,
    facts: { ...input.facts, currentHeadSha: movedSha },
    revalidate: async (_pendingMerge, candidatePath) => {
      assert.ok(candidatePath);
      assert.equal(existsSync(join(candidatePath, "helper.js")), false);
      return "validation-failed";
    },
  });

  assert.deepEqual(result, { kind: "blocked", reason: "validation-failed" });
  assert.equal(existsSync(join(cwd, "helper.js")), true);
  assert.equal(await remoteSha(repo.remotePath, repo.headBranch), movedSha);
});

test("candidate validation preserves explicitly configured ignored seed files", async () => {
  const repo = await createTempRepo();
  const base = await pushCommit(
    repo.sourcePath,
    repo.headBranch,
    ".gitignore",
    ".env\n",
    "ignore local config",
  );
  writeFileSync(join(repo.sourcePath, ".env"), "SDK_HOME=/configured\n");
  const { cwd, input } = await preparePublicationAt(repo, 57, base, [".env"]);
  writeFileSync(join(cwd, "resolution.txt"), "eligible\n");

  const result = await publishIfEligible({
    ...input,
    seedFiles: [".env"],
    revalidate: async (_pendingMerge, candidatePath) => {
      assert.ok(candidatePath);
      assert.equal(readFileSync(join(candidatePath, ".env"), "utf8"), "SDK_HOME=/configured\n");
      return undefined;
    },
  });

  assert.equal(result.kind, "published");
  assert.equal(await remoteSha(repo.remotePath, repo.headBranch), result.commitSha);
  assert.equal(existsSync(join(cwd, ".env")), true);
});
