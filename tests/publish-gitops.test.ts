import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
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
import { prepareWorkspace } from "../src/workspace/worktree.js";
import {
  git,
  headSha,
  isAncestor,
  mergeInProgress,
  unmergedEntries,
} from "../src/workspace/gitops.js";
import { createTempRepo, pushCommit, remoteSha } from "./helpers/gitrepo.js";

const AUTHOR = { name: "Human Developer", email: "developer@example.com" };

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

  assert.deepEqual(await mergeRemoteHead(cwd, repo.headBranch, 1001, AUTHOR), {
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
  const { path: cwd } = await prepareWorkspace({
    sourcePath: repo.sourcePath,
    workspaceRoot: repo.workspaceRoot,
    prNumber,
    headBranch: repo.headBranch,
    headSha: base,
  });
  return {
    repo,
    cwd,
    input: {
      workspacePath: cwd,
      headBranch: repo.headBranch,
      commentId: 1001,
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
