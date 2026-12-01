import {
  git,
  GitError,
  headSha,
  mergeInProgress,
  statusEntries,
  unmergedEntries,
} from "../workspace/gitops.js";

/**
 * Commit and push policy (resolution-publication spec): a deterministic,
 * attributable commit pushed to the existing PR head branch. Never force,
 * never rewrite history, never create or delete branches, never merge the PR.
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
  commentId: number,
  author: CommitAuthor,
  signal?: AbortSignal,
): Promise<{ remoteHeadSha: string; state: "unchanged" | "merged" | "conflicted" }> {
  const cwd = workspacePath;
  await git(["fetch", "origin", `refs/heads/${branch}`], { cwd });
  const { stdout: remoteHeadSha } = await git(["rev-parse", "FETCH_HEAD"], { cwd });
  signal?.throwIfAborted();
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
 * Push HEAD to the existing PR head branch. Non-force by construction: no
 * `--force` flag exists in this invocation, so a rejected push surfaces as a
 * GitError and no history is rewritten.
 */
export async function pushHead(
  workspacePath: string,
  branch: string,
  commit = "HEAD",
): Promise<void> {
  await git(
    ["push", "--porcelain", "--no-follow-tags", "origin", `${commit}:refs/heads/${branch}`],
    {
      cwd: workspacePath,
      env: { LC_ALL: "C" },
    },
  );
}

export function isNonFastForwardPush(error: unknown): boolean {
  return (
    error instanceof GitError &&
    /^!\t[^\t\n]+\t\[rejected\] \((?:non-fast-forward|fetch first)\)$/mu.test(error.stdout)
  );
}
