// @vitest-environment jsdom

import { act } from "react";
import type { ComponentProps, ReactElement, ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ActivityEvent, Agent, HeartbeatRun, Issue, RunLivenessState } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accessApi } from "../api/access";
import { activityApi, type RunForIssue } from "../api/activity";
import { heartbeatsApi, type ActiveRunForIssue } from "../api/heartbeats";
import { issuesApi } from "../api/issues";
import { resetIssueChatBootstrapsForTest, startIssueChatBootstrap } from "../lib/issue-chat-bootstrap";
import { PanelProvider } from "../context/PanelContext";
import { ToastProvider } from "../context/ToastContext";
import { RunsTab } from "../pages/AgentDetail";
import { IssueRunLedger, IssueRunLedgerContent } from "./IssueRunLedger";
import { RecoveredAttemptNotice } from "./RecoveredRetryDisclosure";

vi.mock("../context/SidebarContext", () => ({
  useSidebar: () => ({ isMobile: false }),
}));
vi.mock("@/lib/router", async () => {
  const actual = await import("react-router-dom");
  return {
    ...actual,
    Link: ({ children, to, ...props }: { children: ReactNode; to: string } & ComponentProps<"a">) => (
      <a href={to} {...props}>{children}</a>
    ),
  };
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-04-18T20:00:00.000Z"));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

const isolatedMounts: Array<{ root: Root; container: HTMLDivElement }> = [];

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  while (isolatedMounts.length > 0) {
    const entry = isolatedMounts.pop()!;
    flushSync(() => entry.root.unmount());
    entry.container.remove();
  }
  vi.useRealTimers();
});

function renderIsolated(element: ReactElement): HTMLDivElement {
  const isolatedContainer = document.createElement("div");
  document.body.appendChild(isolatedContainer);
  const isolatedRoot = createRoot(isolatedContainer);
  flushSync(() => isolatedRoot.render(<MemoryRouter>{element}</MemoryRouter>));
  isolatedMounts.push({ root: isolatedRoot, container: isolatedContainer });
  return isolatedContainer;
}

function makeLedgerRun(overrides: Partial<RunForIssue> & { runId: string; status: string }): RunForIssue {
  return {
    agentId: "agent-1",
    adapterType: "codex_local",
    createdAt: "2026-12-15T10:00:00.000Z",
    startedAt: "2026-12-15T10:00:01.000Z",
    finishedAt: "2026-12-15T10:00:10.000Z",
    invocationSource: "assignment",
    usageJson: null,
    resultJson: null,
    ...overrides,
  } as RunForIssue;
}

const retryAgentMap = new Map<string, Pick<Agent, "name">>([["agent-1", { name: "Codie" }]]);

function render(ui: ReactNode) {
  act(() => {
    root.render(ui);
  });
}

function createRun(overrides: Partial<RunForIssue> = {}): RunForIssue {
  return {
    runId: "run-00000000",
    status: "succeeded",
    agentId: "agent-1",
    adapterType: "codex_local",
    startedAt: "2026-04-18T19:58:00.000Z",
    finishedAt: "2026-04-18T19:59:00.000Z",
    createdAt: "2026-04-18T19:58:00.000Z",
    invocationSource: "assignment",
    usageJson: null,
    resultJson: null,
    livenessState: "advanced",
    livenessReason: "Run produced concrete action evidence: 2 activity event(s)",
    continuationAttempt: 0,
    lastUsefulActionAt: "2026-04-18T19:59:00.000Z",
    nextAction: null,
    ...overrides,
  };
}

function createActivity(overrides: Partial<ActivityEvent> = {}): ActivityEvent {
  return {
    id: "activity-1",
    companyId: "company-1",
    actorType: "system",
    actorId: "system",
    action: "issue.updated",
    entityType: "issue",
    entityId: "issue-1",
    agentId: null,
    runId: null,
    details: null,
    createdAt: new Date("2026-04-18T19:57:00.000Z"),
    ...overrides,
  };
}

function createIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: "issue-1",
    companyId: "company-1",
    projectId: null,
    projectWorkspaceId: null,
    goalId: null,
    parentId: null,
    title: "Child issue",
    description: null,
    status: "todo",
    priority: "medium",
    reviewPolicy: null,
    deliveryRequirement: "repository_delivery",
    assigneeAgentId: null,
    assigneeUserId: null,
    responsibleUserId: null,
    checkoutRunId: null,
    executionRunId: null,
    executionAgentNameKey: null,
    executionLockedAt: null,
    createdByAgentId: null,
    createdByUserId: null,
    issueNumber: null,
    identifier: "PAP-1",
    requestDepth: 0,
    billingCode: null,
    assigneeAdapterOverrides: null,
    executionWorkspaceId: null,
    executionWorkspacePreference: null,
    executionWorkspaceSettings: null,
    startedAt: null,
    completedAt: null,
    cancelledAt: null,
    hiddenAt: null,
    createdAt: new Date("2026-04-18T19:00:00.000Z"),
    updatedAt: new Date("2026-04-18T19:00:00.000Z"),
    ...overrides,
    workMode: overrides.workMode ?? "standard",
  };
}

function createActiveRun(overrides: Partial<ActiveRunForIssue> = {}): ActiveRunForIssue {
  return {
    id: "run-live-1",
    status: "running",
    invocationSource: "assignment",
    triggerDetail: null,
    startedAt: "2026-04-18T19:58:00.000Z",
    finishedAt: null,
    createdAt: "2026-04-18T19:58:00.000Z",
    agentId: "agent-1",
    agentName: "CodexCoder",
    adapterType: "codex_local",
    outputSilence: {
      lastOutputAt: "2026-04-18T19:00:00.000Z",
      lastOutputSeq: 4,
      lastOutputStream: "stdout",
      silenceStartedAt: "2026-04-18T19:30:00.000Z",
      silenceAgeMs: 45 * 60 * 1000,
      level: "critical",
      suspicionThresholdMs: 10 * 60 * 1000,
      criticalThresholdMs: 30 * 60 * 1000,
      snoozedUntil: null,
      evaluationIssueId: "issue-eval-1",
      evaluationIssueIdentifier: "PAP-404",
      evaluationIssueAssigneeAgentId: "agent-owner",
    },
    ...overrides,
  };
}

function renderLedger(props: Partial<ComponentProps<typeof IssueRunLedgerContent>> = {}) {
  render(
    <IssueRunLedgerContent
      runs={props.runs ?? []}
      liveRuns={props.liveRuns}
      activeRun={props.activeRun}
      issueStatus={props.issueStatus ?? "in_progress"}
      childIssues={props.childIssues ?? []}
      agentMap={props.agentMap ?? new Map([["agent-1", { name: "CodexCoder" }]])}
      activityEvents={props.activityEvents}
      renderActivityEvent={props.renderActivityEvent}
      resolveUserLabel={props.resolveUserLabel}
      pendingWatchdogDecision={props.pendingWatchdogDecision}
      canRecordWatchdogDecisions={props.canRecordWatchdogDecisions}
      watchdogDecisionError={props.watchdogDecisionError}
      onWatchdogDecision={props.onWatchdogDecision}
    />,
  );
}

describe("IssueRunLedger", () => {
  it("renders every liveness state with exhausted continuation context", () => {
    const states: RunLivenessState[] = [
      "advanced",
      "plan_only",
      "empty_response",
      "blocked",
      "failed",
      "completed",
      "needs_followup",
    ];

    renderLedger({
      runs: states.map((state, index) =>
        createRun({
          runId: `run-${index}0000000`,
          createdAt: `2026-04-18T19:5${index}:00.000Z`,
          livenessState: state,
          livenessReason: state === "needs_followup"
            ? "Run produced useful output but no concrete action evidence; continuation attempts exhausted"
            : `state ${state}`,
          continuationAttempt: state === "needs_followup" ? 3 : 0,
        }),
      ),
    });

    expect(container.textContent).toContain("Advanced");
    expect(container.textContent).toContain("Plan only");
    expect(container.textContent).toContain("Empty response");
    expect(container.textContent).toContain("Blocked");
    expect(container.textContent).toContain("Failed");
    expect(container.textContent).toContain("Completed");
    expect(container.textContent).toContain("Needs follow-up");
    expect(container.textContent).toContain("Exhausted");
    expect(container.textContent).toContain("Continuation attempt 3");
  });

  it("renders historical runs without liveness metadata as unavailable", () => {
    renderLedger({
      runs: [
        createRun({
          livenessState: null,
          livenessReason: null,
          continuationAttempt: undefined,
          lastUsefulActionAt: null,
          nextAction: null,
          resultJson: null,
        }),
      ],
    });

    expect(container.textContent).toContain("No liveness data");
    expect(container.textContent).toContain("Stop Unavailable");
    expect(container.textContent).toContain("Last useful action Unavailable");
  });

  it("interleaves run rows and activity rows by timestamp", () => {
    renderLedger({
      runs: [
        createRun({
          runId: "run-oldest",
          startedAt: "2026-04-18T19:55:00.000Z",
          createdAt: "2026-04-18T19:55:00.000Z",
        }),
        createRun({
          runId: "run-newest",
          startedAt: "2026-04-18T19:59:00.000Z",
          createdAt: "2026-04-18T19:59:00.000Z",
        }),
      ],
      activityEvents: [
        createActivity({
          id: "activity-middle",
          action: "activity-middle",
          createdAt: new Date("2026-04-18T19:57:00.000Z"),
        }),
      ],
      renderActivityEvent: (event) => (
        <div data-testid={`activity-${event.id}`}>{event.action}</div>
      ),
    });

    const text = container.textContent ?? "";
    const newestIndex = text.indexOf("run-newe");
    const activityIndex = text.indexOf("activity-middle");
    const oldestIndex = text.indexOf("run-olde");

    expect(newestIndex).toBeGreaterThanOrEqual(0);
    expect(activityIndex).toBeGreaterThan(newestIndex);
    expect(oldestIndex).toBeGreaterThan(activityIndex);
  });

  it("shows live runs as pending final checks without missing-data language", () => {
    renderLedger({
      runs: [
        createRun({
          status: "running",
          finishedAt: null,
          livenessState: null,
          livenessReason: null,
          continuationAttempt: 0,
          lastUsefulActionAt: null,
          nextAction: null,
          resultJson: null,
        }),
      ],
    });

    expect(container.textContent).toContain("Running now by CodexCoder");
    expect(container.textContent).toContain("Checks after finish");
    expect(container.textContent).toContain("Last useful action No action recorded yet");
    expect(container.textContent).toContain("Stop Still running");
    expect(container.textContent).not.toContain("Liveness pending");
    expect(container.textContent).not.toContain("initial attempt");
  });

  it("surfaces scheduled retry timing and exhaustion state without opening logs", () => {
    renderLedger({
      runs: [
        createRun({
          runId: "run-scheduled",
          status: "scheduled_retry",
          finishedAt: null,
          livenessState: null,
          livenessReason: null,
          retryOfRunId: "run-root",
          scheduledRetryAt: "2026-04-18T20:15:00.000Z",
          scheduledRetryAttempt: 2,
          scheduledRetryReason: "transient_failure",
        }),
        createRun({
          runId: "run-exhausted",
          status: "failed",
          createdAt: "2026-04-18T19:57:00.000Z",
          retryOfRunId: "run-root",
          scheduledRetryAttempt: 4,
          scheduledRetryReason: "transient_failure",
          retryExhaustedReason: "Bounded retry exhausted after 4 scheduled attempts; no further automatic retry will be queued",
        }),
      ],
    });

    expect(container.textContent).toContain("Retry scheduled");
    expect(container.textContent).toContain("Attempt 2");
    expect(container.textContent).toContain("Transient failure");
    expect(container.textContent).toContain("Next retry");
    expect(container.textContent).toContain("Retry exhausted");
    expect(container.textContent).toContain("no further automatic retry will be queued");
    expect(container.textContent).toContain("Manual intervention required");
  });

  it("labels max-turn stops and continuation retries without confusing them with per-run turns", () => {
    renderLedger({
      runs: [
        createRun({
          runId: "run-scheduled-continuation",
          status: "scheduled_retry",
          finishedAt: null,
          livenessState: null,
          livenessReason: null,
          retryOfRunId: "run-max-turns",
          scheduledRetryAt: "2026-04-18T20:15:00.000Z",
          scheduledRetryAttempt: 1,
          scheduledRetryReason: "max_turns_continuation",
        }),
        createRun({
          runId: "run-max-turns",
          resultJson: { stopReason: "max_turns_exhausted" },
          createdAt: "2026-04-18T19:57:00.000Z",
        }),
        createRun({
          runId: "run-continuation-exhausted",
          status: "failed",
          createdAt: "2026-04-18T19:56:00.000Z",
          retryOfRunId: "run-max-turns",
          scheduledRetryAttempt: 3,
          scheduledRetryReason: "max_turns_continuation",
          retryExhaustedReason: "Bounded retry exhausted after 3 scheduled attempts; no further automatic retry will be queued",
        }),
      ],
    });

    expect(container.textContent).toContain("Continuation scheduled");
    expect(container.textContent).toContain("Max-turn continuation");
    expect(container.textContent).toContain("Next continuation");
    expect(container.textContent).toContain("Stop max turns exhausted");
    expect(container.textContent).toContain("Continuation exhausted");
  });

  it("shows timeout, cancel, and budget stop reasons without raw logs", () => {
    renderLedger({
      runs: [
        createRun({
          runId: "run-timeout",
          resultJson: { stopReason: "timeout", timeoutFired: true, effectiveTimeoutSec: 30 },
        }),
        createRun({
          runId: "run-cancel",
          resultJson: { stopReason: "cancelled" },
          createdAt: "2026-04-18T19:57:00.000Z",
        }),
        createRun({
          runId: "run-budget",
          resultJson: { stopReason: "budget_paused" },
          createdAt: "2026-04-18T19:56:00.000Z",
        }),
        createRun({
          runId: "run-background-task",
          resultJson: { stopReason: "unmanaged_background_task_stopped" },
          createdAt: "2026-04-18T19:55:30.000Z",
        }),
        createRun({
          runId: "run-paused",
          resultJson: { stopReason: "paused" },
          createdAt: "2026-04-18T19:55:00.000Z",
        }),
        createRun({
          runId: "run-dispatch-unlaunched",
          resultJson: { stopReason: "dispatch_unlaunched" },
          createdAt: "2026-04-18T19:54:30.000Z",
        }),
      ],
    });

    expect(container.textContent).toContain("timeout (30s timeout)");
    expect(container.textContent).toContain("cancelled");
    expect(container.textContent).toContain("budget paused");
    expect(container.textContent).toContain("unmanaged background task stopped");
    expect(container.textContent).toContain("paused by a user");
    expect(container.textContent).toContain("Stop dispatch never launched");
  });

  it("names the recorded cause of an adapter failure and keeps the plain label for older runs", () => {
    renderLedger({
      runs: [
        createRun({
          runId: "run-adapter-cause",
          status: "failed",
          errorCode: "adapter_failed",
          failureCause: "40001",
          resultJson: { stopReason: "adapter_failed" },
        }),
        createRun({
          runId: "run-adapter-legacy",
          status: "failed",
          errorCode: "adapter_failed",
          resultJson: { stopReason: "adapter_failed" },
          createdAt: "2026-04-18T19:57:00.000Z",
        }),
        createRun({
          runId: "run-adapter-malformed",
          status: "failed",
          errorCode: "adapter_failed",
          failureCause: "select * from secrets",
          resultJson: { stopReason: "adapter_failed" },
          createdAt: "2026-04-18T19:56:00.000Z",
        }),
      ],
    });

    expect(container.textContent).toContain("adapter failed (40001)");
    expect(container.textContent?.match(/adapter failed(?! \()/g)).toHaveLength(2);
    expect(container.textContent).not.toContain("secrets");
  });

  it("surfaces active and completed child issue summaries", () => {
    renderLedger({
      childIssues: [
        createIssue({ id: "child-1", identifier: "PAP-2", title: "Implement worker handoff", status: "in_progress" }),
        createIssue({ id: "child-2", identifier: "PAP-3", title: "Verify final report", status: "done" }),
        createIssue({ id: "child-3", identifier: "PAP-4", title: "Cancelled experiment", status: "cancelled" }),
      ],
    });

    expect(container.textContent).toContain("Child work");
    expect(container.textContent).toContain("1 active, 1 done, 1 cancelled");
    expect(container.textContent).toContain("PAP-2");
    expect(container.textContent).toContain("Implement worker handoff");

    renderLedger({
      childIssues: [
        createIssue({ id: "child-2", identifier: "PAP-3", title: "Verify final report", status: "done" }),
        createIssue({ id: "child-3", identifier: "PAP-4", title: "Cancelled experiment", status: "cancelled" }),
      ],
    });

    expect(container.textContent).toContain("all 2 terminal (1 done, 1 cancelled)");
  });

  it("shows the current execution instruction and clears stale instructions after a recorded successor", () => {
    const execution = {
      phase: "recovery_needed" as const, label: "Stopped", cause: "native_continuation_requires_reconciliation",
      lastConfirmedActivityAt: null, retryAt: null, attempt: 1, maxAttempts: 3,
      recoveryOwner: null, nextAction: "Saved work recovered. Send a message to continue.",
      permittedActions: ["inspect_run"] as const, predecessorRunId: null, successorRunId: null,
    };
    const stopped = createRun({ status: "failed", nextAction: "Repair the retained sandbox.",
      execution: { ...execution, permittedActions: ["inspect_run"] } });
    renderLedger({ runs: [stopped] });
    expect(container.textContent).toContain(execution.nextAction);
    expect(container.textContent).not.toContain("Repair the retained sandbox.");
    renderLedger({ runs: [{ ...stopped, execution: { ...stopped.execution!, phase: "completed",
      label: "Continued in another run", nextAction: null, successorRunId: "successor" } }] });
    expect(container.textContent).not.toContain("Next action:");
  });

  it("uses wrapping-friendly markup for long next action text", () => {
    renderLedger({
      runs: [
        createRun({
          nextAction: "Continue investigating this intentionally-long-next-action-token-that-needs-to-wrap-cleanly-on-mobile-and-desktop-without-overlapping-controls.",
        }),
      ],
    });

    const nextAction = [...container.querySelectorAll("span")]
      .find((node) => node.textContent?.includes("intentionally-long-next-action-token"));
    expect(nextAction?.className).toContain("break-words");
    expect(container.textContent).toContain("Next action:");
  });

  it("shows when older runs are clipped from the ledger", () => {
    renderLedger({
      runs: Array.from({ length: 22 }, (_, index) =>
        createRun({
          runId: `run-${index.toString().padStart(8, "0")}`,
          createdAt: `2026-04-18T19:${String(index).padStart(2, "0")}:00.000Z`,
        }),
      ),
    });

    expect(container.textContent).toContain("2 older items not shown");
  });

  it("renders legacy evaluation context with watchdog actions and a silence badge", () => {
    const onWatchdogDecision = vi.fn();
    renderLedger({
      runs: [createRun({ runId: "run-live-1", status: "running", finishedAt: null })],
      activeRun: createActiveRun(),
      onWatchdogDecision,
    });

    expect(container.textContent).toContain("Critical output silence");
    expect(container.textContent).toContain("PAP-404");
    expect(container.textContent).toContain("Critical silence");
    expect(container.textContent).toContain("Paperclip did not create new delegated recovery work");
    const watchdogBanner = Array.from(container.querySelectorAll("p"))
      .find((node) => node.textContent?.includes("Critical output silence"))
      ?.closest("div");
    expect(watchdogBanner?.className).toMatch(/(?:border-red-500\/30|border-destructive\/30)/);
    expect(watchdogBanner?.className).toMatch(/(?:bg-red-500\/10|bg-danger-surface)/);

    const continueButton = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent?.includes("Continue monitoring"),
    );
    expect(continueButton).not.toBeUndefined();
    act(() => {
      continueButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onWatchdogDecision).toHaveBeenCalledWith({
      runId: "run-live-1",
      decision: "continue",
      evaluationIssueId: "issue-eval-1",
    });
  });

  it.each([
    {
      level: "suspicious" as const,
      heading: "Output silence watchdog warning",
      badge: "Output silence",
    },
    {
      level: "critical" as const,
      heading: "Critical output silence",
      badge: "Critical silence",
    },
  ])("renders a $level UI-only signal without an evaluation-task link", ({ level, heading, badge }) => {
    const onWatchdogDecision = vi.fn();
    const activeRun = createActiveRun();
    renderLedger({
      runs: [createRun({ runId: activeRun.id, status: "running", finishedAt: null })],
      activeRun: createActiveRun({
        outputSilence: {
          ...activeRun.outputSilence!,
          level,
          evaluationIssueId: null,
          evaluationIssueIdentifier: null,
          evaluationIssueAssigneeAgentId: null,
        },
      }),
      onWatchdogDecision,
    });

    expect(container.textContent).toContain(heading);
    expect(container.textContent).toContain(badge);
    expect(container.textContent).toContain("Paperclip did not create or assign a recovery task");
    expect(container.textContent).not.toContain("PAP-404");
    expect(container.querySelector('a[href^="/issues/"]')).toBeNull();
    expect(container.textContent).toContain("Continue monitoring");
    expect(container.textContent).toContain("Snooze 1h");
    expect(container.textContent).toContain("Mark false positive");

    const continueButton = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent?.includes("Continue monitoring"),
    );
    act(() => {
      continueButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onWatchdogDecision).toHaveBeenCalledWith({
      runId: "run-live-1",
      decision: "continue",
      evaluationIssueId: null,
    });
  });

  it("hides watchdog decision actions for known non-owner viewers", () => {
    const onWatchdogDecision = vi.fn();
    renderLedger({
      runs: [createRun({ runId: "run-live-1", status: "running", finishedAt: null })],
      activeRun: createActiveRun(),
      canRecordWatchdogDecisions: false,
      onWatchdogDecision,
    });

    expect(container.textContent).toContain("Critical output silence");
    expect(container.textContent).toContain("PAP-404");
    expect(container.textContent).not.toContain("Continue monitoring");
    expect(container.textContent).not.toContain("Snooze 1h");
    expect(container.textContent).not.toContain("Mark false positive");
    expect(
      Array.from(container.querySelectorAll("button")).filter((button) =>
        /continue|snooze|false positive/i.test(button.textContent ?? ""),
      ),
    ).toHaveLength(0);
    expect(onWatchdogDecision).not.toHaveBeenCalled();
  });

  it("surfaces the responsible user a run acts on behalf of", () => {
    renderLedger({
      runs: [createRun({ runId: "run-obo-1", responsibleUserId: "user-2" })],
      resolveUserLabel: (userId) => (userId === "user-2" ? "Ada Lovelace" : null),
    });

    const chip = container.querySelector('[data-testid="run-on-behalf-of"]');
    expect(chip).not.toBeNull();
    expect(chip?.textContent).toContain("on behalf of");
    expect(chip?.textContent).toContain("Ada Lovelace");
  });

  it("omits the on-behalf-of chip when the run has no responsible user", () => {
    renderLedger({
      runs: [createRun({ runId: "run-obo-2", responsibleUserId: null })],
      resolveUserLabel: () => "Ada Lovelace",
    });

    expect(container.querySelector('[data-testid="run-on-behalf-of"]')).toBeNull();
  });

  it("renders actionable copy for a responsible-user-unauthorized run failure", () => {
    renderLedger({
      runs: [
        createRun({
          runId: "run-denied-1",
          status: "failed",
          livenessState: "failed",
          responsibleUserId: "user-2",
          errorCode: "RESPONSIBLE_USER_UNAUTHORIZED",
        }),
      ],
      resolveUserLabel: () => "Ada Lovelace",
    });

    const notice = container.querySelector('[data-testid="responsible-user-denial-notice"]');
    expect(notice).not.toBeNull();
    expect(notice?.getAttribute("data-denial-tone")).toBe("unauthorized");
    expect(notice?.textContent).toContain("Ada Lovelace");
    expect(notice?.textContent).toContain("Responsible user not authorized");
  });

  it("steers the responsible-user-unavailable failure toward marking work blocked", () => {
    renderLedger({
      runs: [
        createRun({
          runId: "run-denied-2",
          status: "failed",
          livenessState: "failed",
          responsibleUserId: "user-3",
          errorCode: "RESPONSIBLE_USER_UNAVAILABLE",
        }),
      ],
      resolveUserLabel: () => "Grace Hopper",
    });

    const notice = container.querySelector('[data-testid="responsible-user-denial-notice"]');
    expect(notice).not.toBeNull();
    expect(notice?.getAttribute("data-denial-tone")).toBe("unavailable");
    expect(notice?.textContent?.toLowerCase()).toContain("blocked");
  });

  it("does not render a denial notice for a generic agent failure", () => {
    renderLedger({
      runs: [
        createRun({
          runId: "run-denied-3",
          status: "failed",
          livenessState: "failed",
          errorCode: "budget_blocked",
        }),
      ],
    });

    expect(container.querySelector('[data-testid="responsible-user-denial-notice"]')).toBeNull();
  });
});

describe("IssueRunLedgerContent self-healed retry folding", () => {
  it("folds intermediate failed attempts under their succeeding retry and expands full diagnostics on click", () => {
    const runs: RunForIssue[] = [
      makeLedgerRun({
        runId: "winner00-1111-2222-3333-444444444444",
        status: "succeeded",
        livenessState: "completed",
        invocationSource: "automation",
        retryOfRunId: "failed00-1111-2222-3333-444444444444",
        scheduledRetryAttempt: 1,
        scheduledRetryReason: "transient_failure",
        createdAt: "2026-12-15T10:02:00.000Z",
        startedAt: "2026-12-15T10:02:01.000Z",
        finishedAt: "2026-12-15T10:02:20.000Z",
      }),
      makeLedgerRun({
        runId: "failed00-1111-2222-3333-444444444444",
        status: "failed",
        livenessState: "failed",
        errorCode: "workspace_storage_incomplete",
        createdAt: "2026-12-15T10:00:00.000Z",
        startedAt: "2026-12-15T10:00:01.000Z",
        finishedAt: "2026-12-15T10:00:05.000Z",
      }),
    ];
    const retryContainer = renderIsolated(
      <IssueRunLedgerContent runs={runs} issueStatus="done" childIssues={[]} agentMap={retryAgentMap} />,
    );
    expect(retryContainer.textContent).toContain("winner00");
    expect(retryContainer.textContent).not.toContain("failed00");
    expect(retryContainer.textContent).toContain("Recovered after 1 automatic retry");
    const toggle = Array.from(retryContainer.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Recovered after 1 automatic retry"),
    );
    expect(toggle).toBeDefined();
    flushSync(() => toggle!.click());
    expect(retryContainer.textContent).toContain("failed00");
  });

  it("keeps unhealed failures visible and shows Retry pending while an automatic retry is scheduled", () => {
    const unhealed = renderIsolated(
      <IssueRunLedgerContent
        runs={[makeLedgerRun({ runId: "realerr0-1111-2222-3333-444444444444", status: "failed", livenessState: "failed" })]}
        issueStatus="blocked"
        childIssues={[]}
        agentMap={retryAgentMap}
      />,
    );
    expect(unhealed.textContent).toContain("realerr0");
    expect(unhealed.textContent).toContain("Failed");

    const retrying = renderIsolated(
      <IssueRunLedgerContent
        runs={[
          makeLedgerRun({
            runId: "sched000-1111-2222-3333-444444444444",
            status: "scheduled_retry",
            invocationSource: "automation",
            retryOfRunId: "blip0000-1111-2222-3333-444444444444",
            scheduledRetryReason: "transient_failure",
            createdAt: "2026-12-15T10:01:00.000Z",
            startedAt: null,
            finishedAt: null,
          }),
          makeLedgerRun({
            runId: "blip0000-1111-2222-3333-444444444444",
            status: "failed",
            livenessState: "failed",
            createdAt: "2026-12-15T10:00:00.000Z",
          }),
        ]}
        issueStatus="in_progress"
        childIssues={[]}
        agentMap={retryAgentMap}
      />,
    );
    expect(retrying.textContent).toContain("Retry pending");
    expect(retrying.textContent).not.toContain("Failed");

    const notice = renderIsolated(
      <RecoveredAttemptNotice winnerRunId="winner00-1111-2222-3333-444444444444" agentRouteId="codie" />,
    );
    expect(notice.textContent).toContain("Recovered automatically in run winner00");
    expect(notice.querySelector('a[href="/agents/codie/runs/winner00-1111-2222-3333-444444444444"]')).not.toBeNull();
  });

  it("folds self-healed attempts in AgentDetail RunsTab, auto-expands when deep-linked, and lets Hide attempts collapse it", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, enabled: false } } });
    const runs = [
      {
        id: "winner00-1111-2222-3333-444444444444",
        companyId: "comp-1",
        agentId: "agent-1",
        status: "succeeded",
        invocationSource: "automation",
        retryOfRunId: "failed00-1111-2222-3333-444444444444",
        scheduledRetryReason: "transient_failure",
        scheduledRetryAttempt: 1,
        createdAt: "2026-12-15T10:02:00.000Z",
        startedAt: "2026-12-15T10:02:01.000Z",
        finishedAt: "2026-12-15T10:02:10.000Z",
        exitCode: 0,
        usageJson: null,
        resultJson: { summary: "Completed task" },
        contextSnapshot: null,
      },
      {
        id: "failed00-1111-2222-3333-444444444444",
        companyId: "comp-1",
        agentId: "agent-1",
        status: "failed",
        invocationSource: "assignment",
        createdAt: "2026-12-15T10:00:00.000Z",
        startedAt: "2026-12-15T10:00:01.000Z",
        finishedAt: "2026-12-15T10:00:05.000Z",
        exitCode: 1,
        error: "Transient socket reset",
        usageJson: null,
        resultJson: null,
        contextSnapshot: null,
      },
    ] as unknown as HeartbeatRun[];

    const listView = renderIsolated(
      <QueryClientProvider client={client}>
        <PanelProvider>
          <ToastProvider>
            <RunsTab
              runs={runs}
              companyId="comp-1"
              agentId="agent-1"
              agentRouteId="codie"
              selectedRunId={null}
              adapterType="codex_local"
              adapterConfig={{}}
            />
          </ToastProvider>
        </PanelProvider>
      </QueryClientProvider>,
    );
    const listRows = listView.querySelector(".w-72")!;
    expect(listRows.textContent).toContain("winner00");
    // The selected run's detail links its retry parent; the folded list does not
    // render the failed attempt until Show attempts is expanded.
    expect(listRows.textContent).not.toContain("failed00");

    const deepLinked = renderIsolated(
      <QueryClientProvider client={client}>
        <PanelProvider>
          <ToastProvider>
            <RunsTab
              runs={runs}
              companyId="comp-1"
              agentId="agent-1"
              agentRouteId="codie"
              selectedRunId="failed00-1111-2222-3333-444444444444"
              adapterType="codex_local"
              adapterConfig={{}}
            />
          </ToastProvider>
        </PanelProvider>
      </QueryClientProvider>,
    );
    const leftPane = deepLinked.querySelector(".w-72")!;
    expect(leftPane.textContent).toContain("failed00");
    expect(deepLinked.textContent).toContain("Recovered automatically in run winner00");
    const hideButton = Array.from(leftPane.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Hide attempts"),
    );
    expect(hideButton).toBeDefined();
    flushSync(() => hideButton!.click());
    expect(leftPane.textContent).not.toContain("failed00");
  });

  it("renders a 300-run ledger derived from shipped fixtures with all grouping and feed modes active within a strict linear work bound", async () => {
    const { storybookAgents, storybookIssueRuns, storybookLiveRuns } =
      await vi.importActual<typeof import("../../storybook/fixtures/paperclipData")>(
        "../../storybook/fixtures/paperclipData",
      );
    const seedRuns = storybookIssueRuns;
    expect(seedRuns.length).toBeGreaterThan(0);
    const runs: RunForIssue[] = [];
    for (let i = 0; i < 300; i += 2) {
      const template = seedRuns[i % seedRuns.length]!;
      const failedId = `failed-${String(i).padStart(4, "0")}-1111-2222-333333333333`;
      const winnerId = `winner-${String(i + 1).padStart(4, "0")}-1111-2222-333333333333`;
      const useSuperseded = i % 4 === 0;
      const failedTime = new Date(1_700_000_000_000 + i * 1000).toISOString();
      const winnerTime = new Date(1_700_000_000_000 + (i + 1) * 1000).toISOString();
      runs.push(
        {
          ...template,
          runId: failedId,
          status: "failed",
          livenessState: "failed",
          responsibleUserId: "user-1",
          createdAt: failedTime,
          startedAt: failedTime,
          finishedAt: failedTime,
          retryOfRunId: null,
          scheduledRetryReason: null,
          scheduledRetryAttempt: 0,
          resultJson: useSuperseded
            ? { ...(template.resultJson ?? {}), freshContinuationSupersededAt: winnerTime }
            : template.resultJson,
        },
        {
          ...template,
          runId: winnerId,
          status: "succeeded",
          livenessState: "completed",
          invocationSource: "automation",
          responsibleUserId: "user-1",
          createdAt: winnerTime,
          startedAt: winnerTime,
          finishedAt: winnerTime,
          retryOfRunId: useSuperseded ? null : failedId,
          scheduledRetryReason: useSuperseded ? null : "transient_failure",
          scheduledRetryAttempt: useSuperseded ? 0 : 1,
        },
      );
    }
    const activityEvents: ActivityEvent[] = Array.from({ length: 40 }, (_, idx) => ({
      id: `evt-${idx}`,
      companyId: "company-storybook",
      actorType: "system",
      actorId: "system",
      action: "issue.updated",
      entityType: "issue",
      entityId: "issue-1",
      details: {},
      createdAt: new Date(1_700_000_000_000 + idx * 5000),
    })) as unknown as ActivityEvent[];
    const agentsByName = new Map(storybookAgents.map((agent) => [agent.id, { name: agent.name }]));
    let labelLookups = 0;
    let renderedEvents = 0;
    const maxVisibleSliceWork = 25;
    const retryContainer = renderIsolated(
      <IssueRunLedgerContent
        runs={runs}
        liveRuns={storybookLiveRuns}
        issueStatus="in_progress"
        childIssues={[]}
        agentMap={agentsByName}
        activityEvents={activityEvents}
        renderActivityEvent={(event) => {
          renderedEvents += 1;
          if (renderedEvents > maxVisibleSliceWork) throw new Error(`Exceeded visible feed slice render bound: ${renderedEvents}`);
          return <span>{event.id}</span>;
        }}
        resolveUserLabel={(userId) => {
          labelLookups += 1;
          if (labelLookups > maxVisibleSliceWork) throw new Error(`Exceeded visible row user-label lookup bound: ${labelLookups}`);
          return userId;
        }}
      />,
    );
    expect(retryContainer.textContent).toContain("Recovered after 1 automatic retry");
    expect(retryContainer.textContent).toContain("older items not shown");
  });
});

describe("IssueRunLedger request abort and bootstrap reuse", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetIssueChatBootstrapsForTest();
  });

  it("aborts in-flight liveRunsForIssue and activeRunForIssue requests on unmount", async () => {
    vi.spyOn(accessApi, "getCurrentBoardAccess").mockResolvedValue({
      source: "local_implicit",
      isInstanceAdmin: false,
      companyIds: ["company-1"],
    } as Awaited<ReturnType<typeof accessApi.getCurrentBoardAccess>>);
    vi.spyOn(activityApi, "runsForIssue").mockResolvedValue([]);

    let liveRunsSignal: AbortSignal | undefined;
    let activeRunSignal: AbortSignal | undefined;
    vi.spyOn(heartbeatsApi, "liveRunsForIssue").mockImplementation((_issueId, options) => {
      liveRunsSignal = options?.signal;
      return new Promise(() => {});
    });
    vi.spyOn(heartbeatsApi, "activeRunForIssue").mockImplementation((_issueId, options) => {
      activeRunSignal = options?.signal;
      return new Promise(() => {});
    });

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    flushSync(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <MemoryRouter>
              <IssueRunLedger
                issueId="issue-abort-1"
                companyId="company-1"
                issueStatus="in_progress"
                childIssues={[]}
                agentMap={new Map<string, Agent>()}
                hasLiveRuns={true}
              />
            </MemoryRouter>
          </ToastProvider>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(heartbeatsApi.liveRunsForIssue).toHaveBeenCalledTimes(1);
      expect(heartbeatsApi.activeRunForIssue).toHaveBeenCalledTimes(1);
    });
    expect(liveRunsSignal).toBeDefined();
    expect(liveRunsSignal?.aborted).toBe(false);
    expect(activeRunSignal).toBeDefined();
    expect(activeRunSignal?.aborted).toBe(false);

    flushSync(() => root.unmount());
    expect(liveRunsSignal?.aborted).toBe(true);
    expect(activeRunSignal?.aborted).toBe(true);
    container.remove();
    queryClient.clear();
  });

  it("reuses chat-bootstrap activeRun instead of firing a duplicate activeRunForIssue request", async () => {
    vi.spyOn(accessApi, "getCurrentBoardAccess").mockResolvedValue({
      source: "local_implicit",
      isInstanceAdmin: false,
      companyIds: ["company-1"],
    } as Awaited<ReturnType<typeof accessApi.getCurrentBoardAccess>>);
    vi.spyOn(activityApi, "runsForIssue").mockResolvedValue([]);
    const activeRunSpy = vi.spyOn(heartbeatsApi, "activeRunForIssue").mockResolvedValue(null);
    vi.spyOn(issuesApi, "chatBootstrap").mockResolvedValue({
      items: [{
        ref: "issue-boot-1",
        issue: {
          id: "issue-boot-1",
          identifier: "TASK-BOOT-1",
          companyId: "company-1",
          title: "Bootstrapped task",
          status: "in_progress",
          workMode: "standard",
          priority: "medium",
          projectId: null,
          parentId: null,
          description: null,
          assigneeAgentId: null,
          assigneeUserId: null,
          executionRunId: null,
          issueNumber: 1,
          requestDepth: 0,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        recentComments: { comments: [], totalCount: 0, hasMore: false },
        commentInputFacts: {},
        recentActivity: [],
        recentRuns: [],
        interactions: [],
        attachments: [],
        liveRuns: [],
        activeRun: null,
      }],
    } as unknown as Awaited<ReturnType<typeof issuesApi.chatBootstrap>>);

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const bootstrapPromise = startIssueChatBootstrap(queryClient, "company-1", "issue-boot-1");
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    flushSync(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <MemoryRouter>
              <IssueRunLedger
                issueId="issue-boot-1"
                companyId="company-1"
                issueStatus="in_progress"
                childIssues={[]}
                agentMap={new Map<string, Agent>()}
                hasLiveRuns={false}
              />
            </MemoryRouter>
          </ToastProvider>
        </QueryClientProvider>,
      );
    });

    await bootstrapPromise;
    await vi.waitFor(() => expect(issuesApi.chatBootstrap).toHaveBeenCalledTimes(1));
    expect(activeRunSpy).not.toHaveBeenCalled();
    flushSync(() => root.unmount());
    container.remove();
    queryClient.clear();
  });
});
