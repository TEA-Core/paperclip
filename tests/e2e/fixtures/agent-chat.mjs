// Deterministic provider: all effects use the real run-authenticated APIs/MCP transport.
// No DB writes, mocked Paperclip responses, provider calls, or outside workspaces.
// SUP-21902: synthetic delivery shared with tests/e2e/fixtures/tier2-delivery.ts and answered
// by tests/e2e/fixtures/agent-chat-github.mjs.
const DELIVERY_REPO_URL = "https://github.com/TEA-Core/paperclip";
const DELIVERY_DEFAULT_REF = "fold/tea-patches-v2026.722.0";
const RECORDED_MERGE_COMMIT = "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19";
const base = process.env.PAPERCLIP_API_URL;
const headers = {
  Authorization: `Bearer ${process.env.PAPERCLIP_API_KEY}`,
  "Content-Type": "application/json",
};
async function api(path, method = "GET", body) {
  const response = await fetch(`${base}/api${path}`, {
    method,
    headers,
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await response.json();
  if (!response.ok)
    throw new Error(
      `${method} ${path}: ${response.status} ${JSON.stringify(data)}`,
    );
  return data;
}
const run = await api(`/heartbeat-runs/${process.env.PAPERCLIP_RUN_ID}`);
const ctx = run.contextSnapshot;
const task = await api(`/issues/${ctx.issueId}`);
const comment = async (body) =>
  api(`/issues/${task.id}/comments`, "POST", { body });
if (ctx.wakeReason === "onboarding_chat_greeting") {
  await comment("Welcome to Paperclip! I'm your first agent teammate. Tell me what you'd like to achieve, or ask me to interview you so we can work it out together.");
  process.exit(0);
}
if (!task.conversationAgentId) {
  if (task.description?.includes("proactive-digest-fixture")) {
    await api("/agents/me/chat/messages", "POST", {
      body: "## Morning PR digest\n\nPlease review [PR 123](https://github.com/paperclipai/paperclip/pull/123), [PR 456](https://github.com/paperclipai/paperclip/pull/456), and [PR 789](https://github.com/paperclipai/paperclip/pull/789).",
      idempotencyKey: "morning-digest",
    });
    await api(`/issues/${task.id}`, "PATCH", { status: "done", comment: "Digest delivered." });
    process.exit(0);
  }
  const plan = await api(`/issues/${task.id}/documents/plan`);
  await api(`/issues/${task.id}/documents/output`, "PUT", {
    title: "Output",
    format: "markdown",
    body: `Execution received plan: ${plan.body}`,
  });
  // FORK DIVERGENCE (fork-owned done-tier close-evidence guard, absent upstream, slice 2d):
  // the fork refuses every non-board `done` transition whose close comment carries no
  // machine-checkable tier declaration -- server/src/routes/issues.ts evaluateDoneTransitionGuards
  // -> evaluateDoneTierDeclaration (server/src/services/done-transition-guard.ts), 422
  // done_transition_missing_tier_declaration. Upstream at the cutoff dffc2b3ca has no
  // done-transition guard at all, so its bare close comment leaves every handed-off chat task
  // stuck short of `done`. Same adaptation the fork already carries on
  // scripts/mcp-fixtures/servers/acp-stop-agent.mjs. A handed-off chat task has no deliverable
  // head, so Tier 1 would need a landing proof (landed-at-tip / landing-delegated) the fixture cannot supply, hence Tier 2.
  // SUP-21902 makes Tier 2 machine-checkable: the close names a probe head that the guard compares
  // with the merge commit recorded on the task's merged pull_request work product, recorded here
  // against the synthetic delivery repository the handoff project is created with. No assertion
  // in tests/e2e/agent-chat.spec.ts reads this comment body.
  await api(`/issues/${task.id}/work-products`, "POST", {
    type: "pull_request",
    provider: "github",
    externalId: "TEA-Core/paperclip#404",
    title: "PR #404 TEA-Core/paperclip",
    url: "https://github.com/TEA-Core/paperclip/pull/404",
    status: "merged",
    isPrimary: true,
    metadata: {
      prNumber: 404,
      repository: "TEA-Core/paperclip",
      mergedAt: "2026-08-29T00:11:06Z",
      mergeCommitSha: RECORDED_MERGE_COMMIT,
    },
  });
  await api(`/issues/${task.id}`, "PATCH", {
    status: "done",
    comment:
      `Execution finished with its initial plan.\n\nClosed at Tier 2 (live): probe \`deterministic chat handoff fixture run\` head ${RECORDED_MERGE_COMMIT} post-merge: the issue re-read as done.`,
  });
  process.exit(0);
}
if (ctx.wakeReason === "chat_task_completed") {
  await comment(`Delegated work completed: ${ctx.chatCompletionUpdates.map((update) => update.identifier).join(", ")}`);
  process.exit(0);
}
const comments = await api(`/issues/${task.id}/comments?order=asc`);
// FORK DIVERGENCE (fold s3a, upstream #14408 completion turn): a delegated task that
// reaches done wakes its conversation with a completion reporting turn
// (wakeReason chat_task_completed) that names no comment. Upstream's fixture answers it by
// falling back to the latest user comment, which the D9 rule below forbids, so the fork
// fixture answers the completion turn directly from the server-supplied task links.
if (ctx.wakeReason === "chat_task_completed" && Array.isArray(ctx.chatCompletionUpdates)) {
  const finished = ctx.chatCompletionUpdates
    .map((update) => update.identifier ?? update.id)
    .join(", ");
  await comment(`Delegated work completed: ${finished}.`);
  process.exit(0);
}
// FORK DIVERGENCE (D9/SUP-16581, slice 2d): the fork still runs the in-file
// releaseIssueExecutionAndPromote (server/src/services/heartbeat.ts), which
// re-promotes a stopped turn's deferred wake. A wake with no wakeCommentId is
// an assignment/continuation that owns no chat message; falling back to the
// latest user comment let it re-run that comment's turn, racing the
// Stop-then-/new reset in tests/e2e/agent-chat.spec.ts:287. Only a comment the
// wake names, or an interaction continuation, may consume a message here.
const current =
  comments.find((c) => c.id === ctx.wakeCommentId) ??
  (ctx.interactionKind
    ? comments.filter((c) => c.authorUserId).at(-1)
    : undefined);
if (!current) {
  console.log("Wake carried no comment and no interaction; exiting.");
  process.exit(0);
}
let command;
try {
  command = JSON.parse(
    current.body.startsWith("fixture:")
      ? Buffer.from(current.body.slice(8), "base64url").toString()
      : current.body,
  );
} catch {
  command = { action: "reply", text: current.body };
}
if (
  ctx.interactionKind === "request_confirmation" &&
  ctx.interactionStatus === "accepted"
) {
  const plan = await api(`/issues/${task.id}/documents/plan`);
  command = {
    action: "handoff",
    plan: plan.body,
    name: "Approved plan project",
    key: ctx.interactionId,
  };
}
if (ctx.interactionKind === "ask_user_questions")
  command = { action: "reply", text: "Clarification received." };
const writePlan = async (body) => {
  const documents = await api(`/issues/${task.id}/documents`);
  const previous = documents.find((doc) => doc.key === "plan");
  return api(`/issues/${task.id}/documents/plan`, "PUT", {
    title: "Plan",
    format: "markdown",
    body,
    baseRevisionId: previous?.latestRevisionId,
  });
};
const mcp = async (name, args) => {
  const result = await api("/mcp/project-tools", "POST", {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
  if (result.result?.isError || result.error)
    throw new Error(JSON.stringify(result));
  return result.result.structuredContent;
};
console.log("Deterministic chat provider received a turn");
if (command.action === "hold") {
  await comment("Provider is streaming and ready to stop.");
  // Keep a real provider process alive so Stop exercises cancellation and tree holds.
  const streaming = setInterval(() => console.log("Streaming discussion"), 250);
  // The interval is the only thing holding the event loop open, so without a
  // bound this provider is immortal: if the Stop it is waiting for never lands,
  // nothing here ever ends the process and the shard hangs on a live process
  // tree rather than failing. Bound it instead.
  //
  // 90s sits between the two deadlines that matter. The spec's longest poll
  // before it clicks Stop is 60s (tests/e2e/agent-chat.spec.ts), so a real Stop
  // always arrives first and still cancels a running process — the assertion
  // under test is unchanged. The spec's own limit is test.setTimeout(120_000),
  // so the provider can never outlive the test that started it.
  //
  // Bound the FIXTURE, not the spec: serializing the spec side was tried and
  // reverted in b5fd8f33a.
  const HOLD_LIMIT_MS = 90_000;
  setTimeout(() => {
    clearInterval(streaming);
    console.log("Hold window elapsed without a Stop; provider exiting.");
  }, HOLD_LIMIT_MS);
} else if (command.action === "delayed") {
  await comment("Turn started before feature disable.");
  await new Promise((resolve) => setTimeout(resolve, 3000));
  await comment("Active turn settled after feature disable.");
} else if (command.action === "project" || command.action === "handoff") {
  try {
    // An agent key may not choose the repository or ref a project workspace is
    // measured against (board only). The test's board request registers the
    // synthetic delivery repository after this agent creates the project.
    const needsDeliveryRepo =
      command.action === "handoff" && !command.projectId && !command.workspace && !command.urls && !command.ids;
    const args = {
      name: command.name ?? "Fixture project",
      repositoryUrls: command.urls,
      repositoryIds: command.ids,
      workspace:
        command.workspace ??
        (needsDeliveryRepo
          ? { name: "Primary", sourceType: "git_repo", cwd: process.cwd(), isPrimary: true }
          : undefined),
      idempotencyKey: command.key ?? current.id,
    };
    const project = command.projectId
      ? await api(`/projects/${command.projectId}`)
      : command.direct
        ? await api(`/companies/${task.companyId}/projects`, "POST", args)
        : await mcp("create_project", args);
    if (needsDeliveryRepo && !project.workspaces?.some((w) => w.repoUrl === DELIVERY_REPO_URL)) {
      const primary = project.workspaces.find((w) => w.isPrimary);
      await comment(`fixture-delivery-workspace:${project.id}:${primary.id}`);
      const deadline = Date.now() + 45_000;
      let registered = false;
      while (Date.now() < deadline) {
        const currentProject = await api(`/projects/${project.id}`);
        registered = currentProject.workspaces?.some((w) => w.id === primary.id &&
          w.repoUrl === DELIVERY_REPO_URL && w.repoRef === DELIVERY_DEFAULT_REF);
        if (registered) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (!registered) throw new Error("Board did not register the delivery repository");
    }
    const retry = command.projectId
      ? project
      : await mcp("create_project", args);
    if (retry.id !== project.id)
      throw new Error("Project retry created a duplicate");
    if (command.action === "handoff") {
      const plan = command.plan ?? "# Plan\n\nWrite the welcome note.";
      if (!ctx.interactionId) await writePlan(plan);
      const tasks = [];
      for (let index = 0; index < (command.split ? 2 : 1); index++) {
        const input = {
          title: `Execution ${index + 1}`,
          projectId: project.id,
          initialPlan: `${plan}\nPart ${index + 1}`,
          idempotencyKey: `${current.id}-${index}`,
        };
        const child = await mcp("create_task", input);
        const again = await mcp("create_task", input);
        if (again.id !== child.id)
          throw new Error("Task retry created a duplicate");
        tasks.push(`[${child.identifier}](/issues/${child.id})`);
      }
      await comment(`Handed off: ${tasks.join(", ")}`);
    } else await comment(`Project registered: ${project.name}`);
  } catch (error) {
    await comment(`Expected tool result: ${error.message}`);
  }
} else if (command.action === "plan") {
  const plan = await writePlan(command.text);
  if (command.approval)
    await api(`/issues/${task.id}/interactions`, "POST", {
      kind: "request_confirmation",
      continuationPolicy: "wake_assignee",
      payload: {
        version: 1,
        prompt: "Hand this plan off to an assigned project task?",
        acceptLabel: "Approve handoff",
        rejectLabel: "Revise",
        rejectRequiresReason: true,
        target: {
          type: "issue_document",
          key: "plan",
          revisionId: plan.latestRevisionId,
          revisionNumber: plan.latestRevisionNumber,
        },
      },
    });
  await comment("The draft plan is ready for discussion.");
} else if (command.action === "question") {
  await api(`/issues/${task.id}/interactions`, "POST", {
    kind: "ask_user_questions",
    idempotencyKey: current.id,
    continuationPolicy: "wake_assignee",
    payload: {
      version: 1,
      questions: [
        {
          id: "audience",
          prompt: "Who is the welcome note for?",
          selectionMode: "single",
          required: true,
          options: [
            { id: "garden", label: "Garden club" },
            { id: "book", label: "Book club" },
          ],
        },
      ],
    },
  });
  await comment("Please choose an audience.");
} else if (command.action === "digest-followup") {
  const digest = comments.find(c => c.metadata?.chatMessage && c.body.includes("Morning PR digest"));
  if (!digest) throw new Error("Proactive digest is missing from the next human turn's history");
  await comment("The first PR in your morning digest is PR 123.");
} else if (command.action === "history") {
  for (let index = 0; index < 65; index++)
    await comment(`History message ${String(index).padStart(2, "0")}`);
} else {
  await comment(
    `Reply generation ${ctx.conversationSessionGeneration}: ${command.text}`,
  );
}
