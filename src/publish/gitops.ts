import {
  git,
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
  await git(
    ["-c", `user.name=${author.name}`, "-c", `user.email=${author.email}`, "commit", "-m", message],
    { cwd: workspacePath },
  );
  return headSha(workspacePath);
}

export function recoveryMergeMessage(remoteHeadSha: string, commentId: number): string {
  return `Merge remote head ${remoteHeadSha} into resolution (comment ${commentId})`;
}

/** Fetch the PR head and merge that exact revision, preserving any conflict for resolution. */
export async function mergeRemoteHead(
  workspacePath: string,
  branch: string,
  commentId: number,
  author: CommitAuthor,
): Promise<{ remoteHeadSha: string; conflicted: boolean }> {
  const cwd = workspacePath;
  await git(["fetch", "origin", `refs/heads/${branch}`], { cwd });
  const { stdout: remoteHeadSha } = await git(["rev-parse", "FETCH_HEAD"], { cwd });
  try {
    await git(
      [
        "-c",
        `user.name=${author.name}`,
        "-c",
        `user.email=${author.email}`,
        "merge",
        "--no-edit",
        "-m",
        recoveryMergeMessage(remoteHeadSha, commentId),
        remoteHeadSha,
      ],
      { cwd },
    );
  } catch (error) {
    if (!(await mergeInProgress(cwd)) || (await unmergedEntries(cwd)).length === 0) throw error;
    return { remoteHeadSha, conflicted: true };
  }
  return { remoteHeadSha, conflicted: false };
}

/**
 * Push HEAD to the existing PR head branch. Non-force by construction: no
 * `--force` flag exists in this invocation, so a rejected push surfaces as a
 * GitError and no history is rewritten.
 */
export async function pushHead(workspacePath: string, branch: string): Promise<void> {
  await git(["push", "origin", `HEAD:${branch}`], { cwd: workspacePath });
}
