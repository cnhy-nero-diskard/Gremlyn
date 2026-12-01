import type { AgentResult } from "../types.js";
import type { ValidationOutcome } from "../validate/runner.js";
import type { WorkspaceInspection } from "../validate/inspection.js";
import {
  git,
  GitError,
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
  recoveryMergeMessage,
  type CommitAuthor,
} from "./gitops.js";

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
  validation: Pick<ValidationOutcome, "succeeded">;
  expectedHeadSha: string;
  currentHeadSha: string;
  prOpen: boolean;
}

/** Evaluate all six publication preconditions in stable order. */
export function publicationBlockReason(
  facts: PublicationFacts,
): PublicationBlockReason | undefined {
  if (facts.agent.timedOut) return "agent-timeout";
  if (facts.agent.exitCode !== 0) return "agent-nonzero-exit";
  if (!facts.inspection.modified) return "no-changes";
  if (!facts.inspection.ok) return facts.inspection.reason;
  if (!facts.validation.succeeded) return "validation-failed";
  if (facts.expectedHeadSha !== facts.currentHeadSha) return "head-changed";
  if (!facts.prOpen) return "pull-request-closed";
  return undefined;
}

export function resolutionCommitMessage(commentId: number): string {
  return `Resolve review feedback (comment ${commentId})`;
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
  author: CommitAuthor;
  signal: AbortSignal;
  resolveConflict?: (details: { round: number; remoteHeadSha: string }) => Promise<boolean>;
  revalidate: (pendingMerge: boolean) => Promise<PublicationBlockReason | undefined>;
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
        const validationBlock = await input.revalidate(pendingMerge);
        signal.throwIfAborted();
        if (
          conflicted &&
          (validationBlock === "workspace-conflicted" || validationBlock === "validation-failed")
        )
          continue;
        if (validationBlock !== undefined) return { kind: "blocked", reason: validationBlock };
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
        conflicted = false;
        if (input.isPrOpen !== undefined && !(await input.isPrOpen())) {
          signal.throwIfAborted();
          return { kind: "blocked", reason: "pull-request-closed" };
        }
        reconcile = false;
        observedHead = await remoteHeadSha(workspacePath, headBranch);
        if (observedHead !== expectedHead) continue;
      }

      if (reason !== undefined) {
        input.onRecovery?.("retry push", { round, remoteHeadSha: observedHead, reason });
      }
      signal.throwIfAborted();
      try {
        const pushed = await pushHead(workspacePath, headBranch, commitSha, expectedHead, signal);
        if (!pushed) return { kind: "blocked", reason: "head-changed" };
      } catch (error) {
        if (!isNonFastForwardPush(error)) throw error;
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
