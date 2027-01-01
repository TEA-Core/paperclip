/**
 * The explicit per-card merge gate labels (kvLabels, set through the issue
 * PATCH surface). `merge-hold` says the card must not be merged or is parked
 * on a declared wait for an external gate; `grade-required` says the approved
 * head needs a release-assurance GO before it may be armed. The `paperclip.`
 * prefix is reserved and cannot be written through the label API, so these
 * keys are plain writable labels. Residual: anyone who can PATCH the card
 * can remove a label, so the labels are an operator signal, not an
 * authorization boundary. Kept in a dependency-free module so the arm path,
 * the landing sweep, and the recovery paths all read the same signal.
 */
export const MERGE_HOLD_LABEL = "merge-hold";
export const GRADE_REQUIRED_LABEL = "grade-required";

export function readMergeGateLabels(kvLabels: Record<string, string> | null | undefined): {
  mergeHold: boolean;
  gradeRequired: boolean;
} {
  return {
    mergeHold: kvLabels?.[MERGE_HOLD_LABEL] === "true",
    gradeRequired: kvLabels?.[GRADE_REQUIRED_LABEL] === "true",
  };
}

/** True when the card declares a wait on an external merge gate. */
export function isGateWaitingCard(kvLabels: Record<string, string> | null | undefined): boolean {
  const labels = readMergeGateLabels(kvLabels);
  return labels.mergeHold || labels.gradeRequired;
}

/** The reviewer wake text for a pending execution-review stage. */
export function reviewRecoveryInstruction(kvLabels: Record<string, string> | null | undefined): string {
  return isGateWaitingCard(kvLabels)
    ? "The previous reviewer run ended while this execution-review stage was still pending, but this review waits on an external gate. An approval is never the answer to a wait; record the hold and keep waiting for the gate."
    : "The previous reviewer run ended while this execution-review stage was still pending. Submit the review decision now, or mark the issue blocked with the exact unblock action.";
}
