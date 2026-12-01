import {
  cpSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { AgentResult } from "../types.js";
import type { ValidationOutcome } from "../validate/runner.js";
import type { WorkspaceInspection } from "../validate/inspection.js";
import {
  git,
  GitError,
  mergeInProgress,
  remoteHeadSha,
  statusEntries,
  unmergedEntries,
} from "../workspace/gitops.js";
import {
  commitAll,
  commitIndex,
  isNonFastForwardPush,
  mergeRemoteHead,
  pushHead,
  pushRemoteHeadSha,
  recoveryMergeMessage,
  type CommitAuthor,
} from "./gitops.js";

async function withCandidateWorktree<T>(input: {
  workspacePath: string;
  commitSha?: string;
  tree?: string;
  mergeParents?: readonly [string, string];
  seedFiles?: readonly string[];
  run: (candidatePath: string, verifyCandidate: () => Promise<boolean>) => Promise<T>;
}): Promise<{ value?: T; unchanged: boolean }> {
  const root = mkdtempSync(join(tmpdir(), "gremlyn-candidate-"));
  const candidatePath = join(root, "checkout");
  const hooksPath = join(root, "hooks");
  let added = false;
  try {
    mkdirSync(hooksPath);
    let commitSha = input.commitSha;
    if (input.tree !== undefined) {
      if (input.mergeParents === undefined)
        throw new Error("candidate tree is missing merge parents");
      commitSha = (
        await git(
          [
            "-c",
            "user.name=Gremlyn",
            "-c",
            "user.email=gremlyn@localhost",
            "commit-tree",
            input.tree,
            "-p",
            input.mergeParents[0],
            "-p",
            input.mergeParents[1],
            "-m",
            "Temporary publication validation candidate",
          ],
          { cwd: input.workspacePath },
        )
      ).stdout.trim();
    }
    if (commitSha === undefined) throw new Error("candidate commit is unavailable");
    await git(
      [
        "-c",
        `core.hooksPath=${hooksPath}`,
        "worktree",
        "add",
        "--detach",
        candidatePath,
        commitSha,
      ],
      { cwd: input.workspacePath },
    );
    added = true;

    for (const seedFile of input.seedFiles ?? []) {
      const parts = seedFile.split(/[\\/]/u);
      const destination = resolve(candidatePath, seedFile);
      const pathFromRoot = relative(candidatePath, destination);
      if (isAbsolute(seedFile) || parts.includes("..") || pathFromRoot.startsWith("..")) {
        throw new Error(`candidate seed file escapes workspace: ${seedFile}`);
      }
      const source = resolve(input.workspacePath, seedFile);
      mkdirSync(dirname(destination), { recursive: true });
      copyFileSync(source, destination);
    }

    const dependencies = join(input.workspacePath, "node_modules");
    const candidateDependencies = join(candidatePath, "node_modules");
    if (
      !existsSync(candidateDependencies) &&
      existsSync(dependencies) &&
      statSync(dependencies).isDirectory()
    ) {
      cpSync(dependencies, candidateDependencies, { recursive: true, dereference: true });
    }
    const expectedTree = (
      await git(["rev-parse", `${commitSha}^{tree}`], {
        cwd: input.workspacePath,
      })
    ).stdout.trim();
    const verifyCandidate = async () => {
      const head = await git(["rev-parse", "HEAD"], { cwd: candidatePath });
      const tree = await git(["rev-parse", "HEAD^{tree}"], { cwd: candidatePath });
      const status = await git(["status", "--porcelain=v1", "--untracked-files=no"], {
        cwd: candidatePath,
      });
      const indexTree = await git(["write-tree"], { cwd: candidatePath });
      return (
        head.stdout.trim() === commitSha &&
        tree.stdout.trim() === expectedTree &&
        indexTree.stdout.trim() === expectedTree &&
        status.stdout.length === 0
      );
    };
    const unchangedBefore = await verifyCandidate();
    if (!unchangedBefore) return { unchanged: false };
    const value = await input.run(candidatePath, verifyCandidate);
    return { value, unchanged: await verifyCandidate().catch(() => false) };
  } finally {
    if (added) {
      try {
        await git(["worktree", "remove", "--force", candidatePath], { cwd: input.workspacePath });
      } catch {
        rmSync(candidatePath, { recursive: true, force: true });
        await git(["worktree", "prune"], { cwd: input.workspacePath }).catch(() => undefined);
      }
    }
    rmSync(root, { recursive: true, force: true });
  }
}

export type PublicationBlockReason =
  | "agent-timeout"
  | "agent-nonzero-exit"
  | "no-changes"
  | "workspace-invalid"
  | "wrong-branch"
  | "workspace-conflicted"
  | "validation-failed"
  | "head-changed"
  | "push-rejected"
  | "target-branch-deleted"
  | "pull-request-closed";

export interface PublicationFacts {
  agent: Pick<AgentResult, "exitCode" | "timedOut">;
  inspection: WorkspaceInspection;
  validation?: Pick<ValidationOutcome, "succeeded">;
  expectedHeadSha: string;
  currentHeadSha: string;
  prOpen: boolean;
}

/** Evaluate available publication preconditions in stable order. */
export function publicationBlockReason(
  facts: PublicationFacts,
): PublicationBlockReason | undefined {
  if (facts.agent.timedOut) return "agent-timeout";
  if (facts.agent.exitCode !== 0) return "agent-nonzero-exit";
  if (!facts.inspection.modified) return "no-changes";
  if (!facts.inspection.ok) return facts.inspection.reason;
  if (facts.validation !== undefined && !facts.validation.succeeded) return "validation-failed";
  if (facts.expectedHeadSha !== facts.currentHeadSha) return "head-changed";
  if (!facts.prOpen) return "pull-request-closed";
  return undefined;
}

export function resolutionCommitMessage(commentId: number): string {
  return `Resolve review feedback (comment ${commentId})`;
}

/**
 * Keep a same-head validation failure resumable without making its candidate
 * the workspace HEAD. The private ref is evidence only; retry admission still
 * requires this attempt's dirty workspace and the exact prepared head.
 */
async function retainFailedCandidateAsEdits(input: {
  workspacePath: string;
  headBranch: string;
  preparedHead: string;
  commitSha: string;
  attemptId: number;
}): Promise<void> {
  const { workspacePath, headBranch, preparedHead, commitSha, attemptId } = input;
  try {
    const [branch, head, parent, remote, status, unmerged, merging] = await Promise.all([
      git(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: workspacePath }).then(({ stdout }) =>
        stdout.trim(),
      ),
      git(["rev-parse", "HEAD"], { cwd: workspacePath }).then(({ stdout }) => stdout.trim()),
      git(["rev-parse", `${commitSha}^`], { cwd: workspacePath }).then(({ stdout }) =>
        stdout.trim(),
      ),
      remoteHeadSha(workspacePath, headBranch),
      statusEntries(workspacePath),
      unmergedEntries(workspacePath),
      mergeInProgress(workspacePath),
    ]);
    if (
      branch !== headBranch ||
      head !== commitSha ||
      parent !== preparedHead ||
      remote !== preparedHead ||
      status.length > 0 ||
      unmerged.length > 0 ||
      merging
    ) {
      return;
    }

    await git(["update-ref", `refs/gremlyn/retained-attempts/${attemptId}`, commitSha], {
      cwd: workspacePath,
    });
    const [
      branchAfterRetention,
      headAfterRetention,
      parentAfterRetention,
      remoteAfterRetention,
      statusAfterRetention,
    ] = await Promise.all([
      git(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: workspacePath }).then(({ stdout }) =>
        stdout.trim(),
      ),
      git(["rev-parse", "HEAD"], { cwd: workspacePath }).then(({ stdout }) => stdout.trim()),
      git(["rev-parse", `${commitSha}^`], { cwd: workspacePath }).then(({ stdout }) =>
        stdout.trim(),
      ),
      remoteHeadSha(workspacePath, headBranch),
      statusEntries(workspacePath),
    ]);
    if (
      branchAfterRetention !== headBranch ||
      headAfterRetention !== commitSha ||
      parentAfterRetention !== preparedHead ||
      remoteAfterRetention !== preparedHead ||
      statusAfterRetention.length > 0 ||
      (await unmergedEntries(workspacePath)).length > 0 ||
      (await mergeInProgress(workspacePath))
    ) {
      return;
    }
    // Keep staged intent so a force-added ignored file remains visible to the retry.
    await git(["reset", "--soft", preparedHead], { cwd: workspacePath });
  } catch {
    // Keeping the candidate private is preferable to risking a reset after a
    // failed provenance or remote-head check.
  }
}

export type PublicationResult =
  | { kind: "blocked"; reason: PublicationBlockReason }
  | { kind: "cancelled"; commitSha?: string }
  | { kind: "published"; commitSha: string; recovered: boolean };

const MAX_PUSH_ATTEMPTS = 3;

type RecoveryReason = "head-changed" | "push-rejected";
type RecoveryEvent =
  | "merge started"
  | "merge completed"
  | "merge conflicted"
  | "head history changed"
  | "revalidating"
  | "retry push"
  | "exhausted";

/** Commit once, then reconcile and revalidate a moving head within the push bound. */
export async function publishIfEligible(input: {
  facts: PublicationFacts;
  workspacePath: string;
  headBranch: string;
  commentId: number;
  attemptId: number;
  author: CommitAuthor;
  signal: AbortSignal;
  seedFiles?: readonly string[];
  resolveConflict?: (details: { round: number; remoteHeadSha: string }) => Promise<boolean>;
  revalidate: (
    pendingMerge: boolean,
    candidatePath?: string,
    verifyCandidate?: () => Promise<boolean>,
  ) => Promise<PublicationBlockReason | undefined>;
  isPrOpen?: () => Promise<boolean>;
  onCommitted?: (commitSha: string) => void;
  onRecovery?: (
    event: RecoveryEvent,
    details: {
      round: number;
      remoteHeadSha: string;
      reason: RecoveryReason;
    },
  ) => void;
}): Promise<PublicationResult> {
  const { workspacePath, headBranch, signal } = input;
  const blocked = publicationBlockReason(input.facts);
  if (blocked !== undefined && blocked !== "head-changed")
    return { kind: "blocked", reason: blocked };
  if (!input.facts.prOpen) return { kind: "blocked", reason: "pull-request-closed" };

  let commitSha: string | undefined;
  let candidateValidated = false;
  try {
    signal.throwIfAborted();
    const initialCommit = await commitAll(
      workspacePath,
      resolutionCommitMessage(input.commentId),
      input.author,
    );
    if (initialCommit === null) {
      signal.throwIfAborted();
      return { kind: "blocked", reason: "no-changes" };
    }
    commitSha = initialCommit;
    input.onCommitted?.(commitSha);

    let expectedHead = input.facts.expectedHeadSha;
    let observedHead = input.facts.currentHeadSha;
    let reason: RecoveryReason | undefined = blocked;
    let reconcile = reason !== undefined;
    let conflicted = false;
    for (let round = 1; round <= MAX_PUSH_ATTEMPTS; round += 1) {
      signal.throwIfAborted();
      observedHead = await remoteHeadSha(workspacePath, headBranch);
      signal.throwIfAborted();
      if (conflicted || reconcile || observedHead !== expectedHead) {
        reason ??= "head-changed";
        let pendingMerge = true;
        if (!conflicted) {
          input.onRecovery?.("merge started", { round, remoteHeadSha: observedHead, reason });
          signal.throwIfAborted();
          const merge = await mergeRemoteHead(
            workspacePath,
            headBranch,
            expectedHead,
            input.commentId,
            input.author,
            signal,
          );
          if (merge.state === "rewritten") {
            input.onRecovery?.("head history changed", {
              round,
              remoteHeadSha: merge.remoteHeadSha,
              reason: "head-changed",
            });
            return { kind: "blocked", reason: "head-changed" };
          }
          expectedHead = merge.remoteHeadSha;
          observedHead = expectedHead;
          pendingMerge = merge.state !== "unchanged";
          conflicted = merge.state === "conflicted";
          input.onRecovery?.(conflicted ? "merge conflicted" : "merge completed", {
            round,
            remoteHeadSha: expectedHead,
            reason,
          });
        }

        if (conflicted) {
          signal.throwIfAborted();
          const resolved = await input.resolveConflict?.({ round, remoteHeadSha: expectedHead });
          signal.throwIfAborted();
          if (!resolved) continue;
        }

        let candidateTree: string | undefined;
        if (pendingMerge && (await unmergedEntries(workspacePath)).length === 0) {
          candidateTree = await git(["write-tree"], { cwd: workspacePath }).then(
            ({ stdout }) => stdout.trim(),
            () => undefined,
          );
        }
        input.onRecovery?.("revalidating", { round, remoteHeadSha: expectedHead, reason });
        signal.throwIfAborted();
        const candidate =
          pendingMerge && candidateTree === undefined
            ? { value: await input.revalidate(pendingMerge), unchanged: true }
            : await withCandidateWorktree({
                workspacePath,
                ...(pendingMerge
                  ? {
                      tree: candidateTree!,
                      mergeParents: [commitSha!, expectedHead] as const,
                    }
                  : { commitSha: commitSha! }),
                ...(input.seedFiles === undefined ? {} : { seedFiles: input.seedFiles }),
                run: (candidatePath, verifyCandidate) =>
                  input.revalidate(pendingMerge, candidatePath, verifyCandidate),
              });
        const validationBlock = candidate.unchanged ? candidate.value : "validation-failed";
        signal.throwIfAborted();
        if (
          conflicted &&
          (validationBlock === "workspace-conflicted" || validationBlock === "validation-failed")
        )
          continue;
        if (validationBlock !== undefined) {
          if (validationBlock === "validation-failed" && reason === undefined && !pendingMerge) {
            await retainFailedCandidateAsEdits({
              workspacePath,
              headBranch,
              preparedHead: input.facts.expectedHeadSha,
              commitSha,
              attemptId: input.attemptId,
            });
          }
          signal.throwIfAborted();
          return { kind: "blocked", reason: validationBlock };
        }
        if (pendingMerge) {
          const cwd = workspacePath;
          const heads = await git(["rev-parse", "HEAD", "MERGE_HEAD"], { cwd }).then(
            ({ stdout }) => stdout,
            () => undefined,
          );
          const validatedTree = await git(["write-tree"], { cwd }).then(
            ({ stdout }) => stdout.trim(),
            () => undefined,
          );
          const entries = await statusEntries(cwd);
          signal.throwIfAborted();
          if (
            heads !== `${commitSha}\n${expectedHead}` ||
            candidateTree === undefined ||
            validatedTree !== candidateTree ||
            entries.some((entry) => entry.startsWith("??") || entry[1] !== " ")
          ) {
            return { kind: "blocked", reason: "workspace-invalid" };
          }
          commitSha = await commitIndex(
            workspacePath,
            recoveryMergeMessage(expectedHead, input.commentId),
            input.author,
          );
          input.onCommitted?.(commitSha);
          signal.throwIfAborted();
          const committedTree = await git(["rev-parse", `${commitSha}^{tree}`], { cwd }).then(
            ({ stdout }) => stdout.trim(),
            () => undefined,
          );
          signal.throwIfAborted();
          if (committedTree !== candidateTree) {
            return { kind: "blocked", reason: "workspace-invalid" };
          }
        }
        candidateValidated = true;
        conflicted = false;
        reconcile = false;
        observedHead = await remoteHeadSha(workspacePath, headBranch);
        if (observedHead !== expectedHead) continue;
      }

      if (reason !== undefined) {
        input.onRecovery?.("retry push", { round, remoteHeadSha: observedHead, reason });
      }
      signal.throwIfAborted();
      if (!candidateValidated) {
        const candidate = await withCandidateWorktree({
          workspacePath,
          commitSha,
          ...(input.seedFiles === undefined ? {} : { seedFiles: input.seedFiles }),
          run: (candidatePath, verifyCandidate) =>
            input.revalidate(false, candidatePath, verifyCandidate),
        });
        signal.throwIfAborted();
        const validationBlock = candidate.unchanged ? candidate.value : "validation-failed";
        if (validationBlock !== undefined) {
          if (validationBlock === "validation-failed" && reason === undefined) {
            await retainFailedCandidateAsEdits({
              workspacePath,
              headBranch,
              preparedHead: input.facts.expectedHeadSha,
              commitSha,
              attemptId: input.attemptId,
            });
          }
          signal.throwIfAborted();
          return { kind: "blocked", reason: validationBlock };
        }
        candidateValidated = true;
      }
      signal.throwIfAborted();
      if (input.isPrOpen !== undefined) {
        const prOpen = await input.isPrOpen();
        signal.throwIfAborted();
        if (!prOpen) return { kind: "blocked", reason: "pull-request-closed" };
      }
      try {
        const pushed = await pushHead(workspacePath, headBranch, commitSha, expectedHead, signal);
        if (!pushed) return { kind: "blocked", reason: "head-changed" };
      } catch (error) {
        if (!isNonFastForwardPush(error)) throw error;
        const latestHead = await pushRemoteHeadSha(workspacePath, headBranch);
        signal.throwIfAborted();
        if (latestHead === expectedHead) throw error;
        observedHead = latestHead;
        reason ??= "push-rejected";
        reconcile = true;
        continue;
      }
      return { kind: "published", commitSha, recovered: reason !== undefined };
    }

    signal.throwIfAborted();
    const exhaustedReason = reason ?? "head-changed";
    input.onRecovery?.("exhausted", {
      round: MAX_PUSH_ATTEMPTS,
      remoteHeadSha: observedHead,
      reason: exhaustedReason,
    });
    signal.throwIfAborted();
    return { kind: "blocked", reason: exhaustedReason };
  } catch (error) {
    if (signal.aborted)
      return commitSha === undefined ? { kind: "cancelled" } : { kind: "cancelled", commitSha };
    if (error instanceof GitError && error.args[0] === "ls-remote" && error.exitCode === 2) {
      return { kind: "blocked", reason: "target-branch-deleted" };
    }
    throw error;
  }
}
