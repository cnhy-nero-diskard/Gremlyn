import {
  git,
  GitError,
  headSha,
  isAncestor,
  mergeInProgress,
  statusEntries,
  unmergedEntries,
} from "../workspace/gitops.js";

/**
 * Commit and push policy (resolution-publication spec): a deterministic,
 * attributable commit pushed to the existing PR head branch. Never publish a
 * non-fast-forward update, rewrite history, create or delete branches, or merge the PR.
 */

export interface CommitAuthor {
  name: string;
  email: string;
}

/**
 * Commit every modification in the workspace with the given message.
 * Returns the new commit sha, or null when the workspace is clean
 * (agent exited successfully having changed nothing).
 */
export async function commitAll(
  workspacePath: string,
  message: string,
  author: CommitAuthor,
): Promise<string | null> {
  if ((await statusEntries(workspacePath)).length === 0) return null;
  await git(["add", "-A"], { cwd: workspacePath });
  return commitIndex(workspacePath, message, author);
}

/** Commit the index without staging other changes left by validation. */
export async function commitIndex(
  workspacePath: string,
  message: string,
  author: CommitAuthor,
): Promise<string> {
  await git(
    ["-c", `user.name=${author.name}`, "-c", `user.email=${author.email}`, "commit", "-m", message],
    { cwd: workspacePath },
  );
  return headSha(workspacePath);
}

export function recoveryMergeMessage(remoteHeadSha: string, commentId: number): string {
  return `Merge remote head ${remoteHeadSha} into resolution (comment ${commentId})`;
}

/** Fetch and merge the PR head, leaving the merge pending until it passes validation. */
export async function mergeRemoteHead(
  workspacePath: string,
  branch: string,
  expectedHeadSha: string,
  commentId: number,
  author: CommitAuthor,
  signal?: AbortSignal,
): Promise<{
  remoteHeadSha: string;
  state: "unchanged" | "merged" | "conflicted" | "rewritten";
}> {
  const cwd = workspacePath;
  await git(["fetch", "origin", `refs/heads/${branch}`], { cwd });
  const { stdout: remoteHeadSha } = await git(["rev-parse", "FETCH_HEAD"], { cwd });
  signal?.throwIfAborted();
  if (!(await isAncestor(cwd, expectedHeadSha, remoteHeadSha.trim()))) {
    return { remoteHeadSha: remoteHeadSha.trim(), state: "rewritten" };
  }
  try {
    await git(
      [
        "-c",
        `user.name=${author.name}`,
        "-c",
        `user.email=${author.email}`,
        "merge",
        "--no-ff",
        "--no-commit",
        "--no-edit",
        "-m",
        recoveryMergeMessage(remoteHeadSha, commentId),
        remoteHeadSha,
      ],
      { cwd },
    );
  } catch (error) {
    if (!(await mergeInProgress(cwd)) || (await unmergedEntries(cwd)).length === 0) throw error;
    return { remoteHeadSha, state: "conflicted" };
  }
  return { remoteHeadSha, state: (await mergeInProgress(cwd)) ? "merged" : "unchanged" };
}

/**
 * Push HEAD to the existing PR head branch. When an expected SHA is supplied,
 * fast-forward ancestry is verified locally and the lease prevents
 * updating a ref that moved or disappeared before negotiation. Returns false
 * without pushing when the candidate is not a fast-forward from that SHA.
 */
export async function pushHead(
  workspacePath: string,
  branch: string,
  commit = "HEAD",
  expectedRemoteHead?: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const args = ["push", "--porcelain", "--no-follow-tags"];
  if (expectedRemoteHead !== undefined) {
    const fastForward = await isAncestor(workspacePath, expectedRemoteHead, commit);
    signal?.throwIfAborted();
    if (!fastForward) return false;
    // This lease is an atomic expected-old check; ancestry keeps it fast-forward-only.
    args.push(`--force-with-lease=refs/heads/${branch}:${expectedRemoteHead}`);
  }
  args.push("origin", `${commit}:refs/heads/${branch}`);
  await git(args, {
    cwd: workspacePath,
    env: { LC_ALL: "C" },
  });
  return true;
}

/** Read the pushed ref from the push endpoint, which may differ from fetch origin. */
export async function pushRemoteHeadSha(workspacePath: string, branch: string): Promise<string> {
  const url = (
    await git(["remote", "get-url", "--push", "origin"], { cwd: workspacePath })
  ).stdout.trim();
  const { stdout } = await git(["ls-remote", "--exit-code", url, `refs/heads/${branch}`], {
    cwd: workspacePath,
  });
  return stdout.split("\t", 1)[0]!;
}

export function isNonFastForwardPush(error: unknown): boolean {
  return (
    error instanceof GitError &&
    /^!\t[^\t\n]+\t(?:\[rejected\] \((?:non-fast-forward|fetch first|stale info)\)|\[remote rejected\] \((?:failed to update ref|incorrect old value provided)\))$/mu.test(
      error.stdout,
    )
  );
}
