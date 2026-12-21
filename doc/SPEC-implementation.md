# Paperclip V1 Implementation Spec

Status: Implementation contract for first release (V1)
Date: 2026-04-28
Audience: Product, engineering, and agent-integration authors
Source inputs: `GOAL.md`, `PRODUCT.md`, `SPEC.md`, `DATABASE.md`, current monorepo code

## 1. Document Role

`SPEC.md` remains the long-horizon product spec.
This document is the concrete, build-ready V1 contract.
When there is a conflict, `SPEC-implementation.md` controls V1 behavior.

## 2. V1 Outcomes

Paperclip V1 must provide a full control-plane loop for autonomous agents:

1. A human board creates a company and defines goals.
2. The board creates and manages agents in an org tree.
3. Agents receive and execute tasks via heartbeat invocations.
4. All work is tracked through tasks/comments with audit visibility.
5. Token/cost usage is reported and budget limits can stop work.
6. The board can intervene anywhere (pause agents/tasks, override decisions).
   An effective task or ancestor pause replaces the message composer with an
   amber Resume takeover. New board messages, including updates with comments,
   are rejected until the hold is released. Drafts survive pause and resume.

Success means one operator can run a small AI-native company end-to-end with clear visibility and control.

## 3. Explicit V1 Product Decisions

These decisions close open questions from `SPEC.md` for V1.

| Topic | V1 Decision |
|---|---|
| Tenancy | Single-tenant deployment, multi-company data model |
| Company model | Company is first-order; all business entities are company-scoped |
| Board | Single human board operator per deployment |
| Org graph | Strict tree (`reports_to` nullable root); no multi-manager reporting |
| Visibility | Issues remain company-open by default. Opt-in `private` issues use task ACLs; deployment exposure flags remain independent of work-object privacy. |
| Communication | Tasks + comments only (no separate chat system) |
| Composer shortcuts | Task replies and new tasks submit with Enter; Shift+Enter adds a new line. The off-by-default `enableLegacyComposerSubmit` preference in Experimental settings restores Command/Ctrl+Enter submission and Enter for a new line. |
| Experimental voice transport | Speko browser voice can create or resume a task through the existing chat-connection delivery/publication pipeline. The selected Paperclip agent retains execution authority. Phone support remains gated on live continuation qualification. |
| Task ownership | Single assignee; atomic checkout required for `in_progress` transition |
| Task watchdogs | A task watchdog is an explicitly configured, issue-subtree-scoped verification and recovery capacity. It may restore live task paths inside the watched subtree; for issue-thread interaction resolution it is an ordinary agent subject to the same audience and containment checks, not board authority, active-run output monitoring, or general liveness recovery. |
| Recovery | Liveness/watchdog recovery preserves explicit ownership: continue interrupted local conversations with bounded fresh turns and preserved history, never replay tool calls automatically; retain native ownership and real execution gates; preserve verified stop evidence and reconsider saved post-stop user messages after cleanup; otherwise open visible source-scoped recovery actions by default, use issue-backed recovery only for independent repair work, or require human escalation (see `doc/execution-semantics.md`) |
| Agent adapters | Built-in `process`, `http`, local CLI/session adapters, and OpenClaw gateway support; external adapters can also be loaded through the adapter plugin flow |
| Plugin framework | Local/self-hosted early plugin runtime is in scope; cloud marketplace and packaged public distribution remain out of scope |
| Auth | Mode-dependent human auth (`local_trusted` implicit board in current code; authenticated mode uses sessions), API keys for agents |
| Budget period | Monthly UTC calendar window |
| Budget enforcement | Best-effort admission, soft alerts and asynchronous threshold auto-pause |
| Deployment modes | Canonical model is `local_trusted` + `authenticated` with `private/public` exposure policy (see `doc/DEPLOYMENT-MODES.md`) |

Low-trust agent presets are containment controls for hostile automated work, not
general project or issue privacy controls. The core preset resolver contract is
documented in `doc/LOW-TRUST-PRESETS.md`.

## 4. Current Baseline (Repo Snapshot)

As of 2026-02-17, the repo already includes:

- Node + TypeScript backend with REST CRUD for `agents`, `projects`, `goals`, `issues`, `activity`
- React UI pages for dashboard/agents/projects/goals/issues lists
- PostgreSQL schema via Drizzle with embedded PostgreSQL fallback when `DATABASE_URL` is unset

V1 implementation extends this baseline into a company-centric, governance-aware control plane.

## 5. V1 Scope

## 5.1 In Scope

Company administrators may opt in to native Codex and Claude Code logs/traces
through [company agent observability](agent-observability.md), using a single
company destination and encrypted credentials. This is separate from first-party
Telemetry and infrastructure tracing.


- Company lifecycle (create/list/get/update/archive)
- Goal hierarchy linked to company mission
- Agent lifecycle with org structure and adapter configuration
- Task lifecycle with parent/child hierarchy and comments
- Atomic task checkout and explicit task status transitions
- Board approvals for hires and CEO strategy proposal
- Heartbeat invocation, status tracking, and cancellation
- Cost event ingestion and rollups (agent/task/project/company)
- Budget settings and hard-stop enforcement
- Board web UI for dashboard, org chart, tasks, agents, approvals, costs
- Agent-facing API contract (task read/write, heartbeat report, cost report)
- Auditable activity log for all mutating actions

## 5.2 Out of Scope (V1)

- Cloud-grade plugin marketplace/distribution beyond the local/self-hosted plugin runtime
- Revenue/expense accounting beyond model/token costs
- Knowledge base subsystem
- Public marketplace (ClipHub)
- Multi-board governance (multiple board UIs for a single company)
- Automatic self-healing orchestration (auto-reassign/retry planners)

Role-based human permission granularity is V1 — see the `humans-and-permissions`
plan, the `principal_permission_grants` table, and the `PERMISSION_KEYS` set
in `packages/shared/src/constants.ts`.

## 6. Architecture

### Experimental persistent cases and handoffs

Standalone cases (`enableCases`) are independent of the experimental pipeline
case model. A passive case has no execution requirement. `work_issue_id` binds at
most one primary ordinary task per case and one primary case per task. Handoffs
reuse that task, update its assignee through normal task policy, and store a free
text phase separately from case/task status. They do not satisfy review gates.

Native `create_case` requires `kickoff` and exactly one of `workflowId` or
`workflow_document_text`, delegating to ordinary case handoff acceptance.
New-case API handoffs accept the same choice. The selected prompt is saved verbatim as ordinary task document key `workflow`, title
`Workflow`, format `markdown`. Missing or blank text is rejected before mutation.
Top-level `initialDocuments` belongs to first-task kickoff: normalized, unique
task document keys, at most 20 additional documents and 200,000 total body
characters including the workflow. Its key is reserved from additional seeds.
The acceptance transaction writes
ordinary task documents, attribution and activity before durable wake delivery.
Retries share the kickoff receipt and cannot repeat document revisions. Existing
primary tasks, binding existing tasks and terminal handoffs reject initial
documents. There is no passive native creation branch or document seed storage. Native case-document
tools are retired; case detail and execution context roll up authorized task
document references, omitting bodies and system keys. Historical case document
storage and REST reads remain compatible.

Starting the first new task of an existing passive case also requires a workflow
ID or inline workflow text. New-case binding may create `workflow` on the bound task with ordinary task
mutation authority and create-only revision semantics; an existing key conflicts
atomically. Later handoffs of an existing primary task omit workflow text and
revise it through ordinary task document tools. Existing stored cases are not
backfilled. Receiving agents are instructed to read the task's workflow document;
its authorized metadata precedes the document reference budget, while its body
is read on demand. Recommend both a Mermaid `stateDiagram-v2` map and prose
defining each transition's trigger, evidence, destination agent, human wait/resume
rules, and correction/escalation limits. State IDs match phases and named edge
outcomes are defined in prose. No graph parser, guard interpreter or new workflow
execution service is added.

Reusable `workflows` are company-scoped definitions with a name, Markdown prompt,
and ordinary attribution/timestamps. Cases hold an optional `workflowId`; their
case type, facts, status and free-text phase remain independent. There are no
workflow versions, workflow runs, state graphs, or role bindings. The task's
`workflow` document is the effective procedure and owns its revision history.
Editing a shared definition affects future adoptions only.

Agent handoffs omit `workflowId` to preserve the relationship and document,
supply an ID to adopt the latest prompt (including the current ID to refresh),
or supply null to detach while retaining instructions. Acceptance snapshots the
selected prompt, previous/next workflow IDs, names and phases, and the document's
base revision. Transfer applies the relationship, phase and effective document
revision in one transaction after outgoing execution settles. Intervening
changes to the workflow document hold adoption with the existing revision
conflict; cancel and submit new intent after reading current state. Cancelled,
unapplied intent changes neither instructions nor workflow routing. Applied
retries never create another document revision. Generic case updates cannot
change workflow routing. Historical handoffs remain readable without inferred
workflow assignments, and repeated visits are distinct handoffs. Captured names
survive renames. Terminal completion semantics are unchanged.

Company list/create and individual read/update workflow endpoints, plus native
`list_workflows`, `read_workflow`, `create_workflow` and `update_workflow`, share
`experimental.enableCases`. Lists and mutation receipts return metadata; prompt
reads are on demand, using bounded native API JSON text pages. The existing
company authorization, source-trust and run mutation fences apply. Definitions
are company-shared; no case document is automatically published into them.
Existing case pages and Audit show current and captured workflow names/phases,
distinguishing pending intent from applied transitions. Authoring is API/agent
first; there is no workflow editor or deletion lifecycle.

`case_handoffs` is a durable, principal-idempotent intent/delivery ledger.
Acceptance atomically stores the comment, links, observed revisions, audit, and
delivery identity. A running source yields; it retains execution ownership until
provider termination and workspace/session settlement are proven. Its late
mutations cannot complete transferred work. Delivery uses the ordinary wake queue
with a stable receipt, preserving Stop, private access, responsible-user, pause,
and budget rules. A queued receipt is not proof that the recipient ran.
Whole-company deletion removes cases and their history before tasks and agents.
Permanent deletion of an individual agent with retained handoff history returns
`409 agent_case_history_retained`; keep that agent terminated to preserve attribution.

An existing case with a primary task may instead receive `to: "done"`.
This terminal handoff records `awaiting_completion`, keeps assignment and
execution unchanged, and returns `callerMustYield: false`. Normal task
completion remains authoritative: accepted transition to `done` atomically
closes the case, sets its phase to `done` and records the handoff as `completed`.
A task already done settles immediately. Reviews, questions and other legitimate
waits do not close the case. Stop, task cancellation and reassignment cancel
the intent. Recording a terminal intent cannot manufacture completion evidence
or bypass review. Ordinary task completion without this intent leaves case
status unchanged. Settling an admitted intent remains available while cases
are disabled, like outgoing-execution cleanup.

`case_access_sources` retains existing task/project boundaries. All sources must
remain readable; unlinking or deletion cannot widen access. The same policy covers
case contents, documents, revisions, annotations, assets, history, audit, and live
publication. Agents cannot supply creator or responsible-user overrides.

The REST operation is `POST /api/companies/:companyId/case-handoffs`; native agents
use `handoff_case`. History, retry, and cancel stay on the case. Workflow routing
lives in prompts/skills, without a server-configured phase graph. See
[persistent case handoffs](plans/2026-10-19-persistent-case-handoffs.md).

Native standard-mode agents also have `create_case`, `read_case` and
`update_case`. Reads and updates default to the task's primary case and preserve
the standalone-case authorization, provenance and audit rules of REST. Case
updates expose facts only; routing, status and permissions remain outside those
updates. Update receipts deduplicate identical keys within one admitted run;
creation and handoff receipts remain principal-scoped. Ordinary `read_document`
and `write_document` manage the active task's revisioned documents.

`read_case` keeps small responses structured. Large responses return bounded
`readPage.text` JSON chunks with case/task routing versions on every page. Use
`section: "fields"` to retrieve the entire fields object, including large keys,
strings, and arrays. Continue with the same `section` and `snapshot`, passing
`offsetBytes: readPage.nextOffsetBytes` until it is null; concatenate the text
before parsing JSON. A 409 means facts, accessible references, or routing changed:
restart at offset zero without the old snapshot. Each page reauthorizes current case access through
`GET /api/cases/:id?agentRead=true`; no generic API tool or asset grant is needed.
`limitBytes` is 4–8192 UTF-8 bytes. Ordinary REST reads retain their existing full
response, and ordinary `update_case` mutation receipts remain unchanged.
For `section: "document"`, require `documentKey` and optionally
`documentIssueId`. Omit the task ID for historical case-owned documents; a
supplied ID must identify the case's primary or currently linked task. Return
the selected document as bounded JSON pages. Recheck source access, linkage,
and document trust on every page, and reject system or quarantined documents.
Document identity, revision and body participate in the snapshot. These reads
work without generic API tools and confer no additional mutation authority.

Case context is authorized on each admission. Fresh sessions receive a bounded
snapshot; verified native continuations send current routing metadata and new
handoff instructions, plus case facts when their content or document revisions
change. An incompatible or unproven prior projection falls back to full context.
This limits repeated input without treating prepared database snapshots as proof
that a provider received them.

The existing Cases navigation opens read-only list and detail pages. List filters
are URL-backed and applied before authorized pagination. A distinct-types read
uses the same case visibility policy. Rows include batched current work context;
detail preserves document previews/revisions, attachments, references, activity
and handoff history. No case mutation or handoff recovery controls appear there.

## 6.1 Runtime Components

- `server/`: REST API, auth, orchestration services
- `ui/`: Board operator interface
- `packages/db/`: Drizzle schema, migrations, DB clients (Postgres)
- `packages/shared/`: Shared API types, validators, constants

## 6.2 Data Stores

- Primary: PostgreSQL
- Local default: embedded PostgreSQL at `~/.paperclip/instances/default/db`
- Optional local prod-like: Docker Postgres
- Optional hosted: Supabase/Postgres-compatible
- File/object storage:
  - local default: `~/.paperclip/instances/default/data/storage` (`local_disk`)
  - cloud: S3-compatible object storage (`s3`)

## 6.3 Background Processing

A lightweight scheduler/worker in the server process handles:

- heartbeat trigger checks
- stuck run detection
- budget threshold checks

Separate queue infrastructure is not required for V1.

## 7. Canonical Data Model (V1)

All core tables include `id`, `created_at`, `updated_at` unless noted.

## 7.0 Auth Tables

Human auth tables (`users`, `sessions`, and provider-specific auth artifacts) are managed by the selected auth library. This spec treats them as required dependencies and references `users.id` where user attribution is needed.

## 7.1 `companies`

- `id` uuid pk
- `name` text not null
- `description` text null
- `status` enum: `active | paused | archived`
- `pause_reason` text null
- `paused_at` timestamptz null
- `issue_prefix` text not null
- `issue_counter` int not null
- `budget_monthly_cents` int not null default 0
- `spent_monthly_cents` int not null default 0
- `require_board_approval_for_new_agents` boolean not null default false
- feedback sharing consent fields

Invariant: every business record belongs to exactly one company.

## 7.2 `agents`

- `id` uuid pk
- `company_id` uuid fk `companies.id` not null
- `name` text not null
- `role` text not null
- `title` text null
- `icon` text null
- `status` enum: `active | paused | idle | running | error | pending_approval | terminated | deleted`
- `reports_to` uuid fk `agents.id` null
- `capabilities` text null
- `adapter_type` text; built-ins include `process`, `http`, `claude_local`, `codex_local`, `gemini_local`, `opencode_local`, `pi_local`, `cursor`, `hermes_local`, `hermes_gateway`, and `openclaw_gateway`
- `adapter_config` jsonb not null
- `runtime_config` jsonb not null default `{}`; contains Paperclip runtime policy such as heartbeat scheduling and debug settings
- `default_environment_id` uuid fk `environments.id` null
- `context_mode` enum: `thin | fat` default `thin`
- `budget_monthly_cents` int not null default 0
- `spent_monthly_cents` int not null default 0
- pause fields: `pause_reason`, `paused_at`
- `permissions` jsonb not null default `{}`
- `last_heartbeat_at` timestamptz null
- `metadata` jsonb null
- `created_by_user_id` text null; the human user who created or requested the agent. Null for agent-requested and system-created agents. The agent overview shows it only when the company has more than one human member; the local Board principal is never counted or shown.

Invariants:

- agent and manager must be in same company
- no cycles in reporting tree
- `terminated` and `deleted` agents cannot be resumed (`deleted` is the tombstone left by agent delete: comments, activity, runs and sessions are kept, the row is anonymized)

Agent configuration also has a versioned YAML representation in the Advanced
tab, including instruction text, skills, tools, channels, permissions, secrets,
API key operations, and revision restore. Resource saves use their owning APIs
and expose partial failures; they are not a cross-resource transaction.
[Agent configuration YAML](agent-configuration-yaml.md) defines its schema,
replacement semantics, secret preservation, and revision preconditions. It uses
the existing configuration and resource APIs, retaining their authorization
and approval gates. Agent lifecycle commands remain separate actions.

`agents:read` permits redacted configuration, configured skills, instruction
content and history reads without write authority. `agents:configure` remains
read/write; `agents:suggest-changes` retains reads and consented changes. Own
configuration/history reads require no peer-read grant. Target scopes, company
boundaries and responsible-user authority still apply. Standard agents receive
read access by default, with a one-time read-only rollout to eligible existing
agents. See [agent permission defaults](agent-permission-defaults.md).

## 7.3 `agent_api_keys`

- `id` uuid pk
- `agent_id` uuid fk `agents.id` not null
- `company_id` uuid fk `companies.id` not null
- `name` text not null
- `key_hash` text not null
- `last_used_at` timestamptz null
- `revoked_at` timestamptz null

Invariant: plaintext key shown once at creation; only hash stored.

### Agent cryptographic identity

Each agent also has one Ed25519 identity in `agent_identity_keys`, separate from
API bearer keys and company secrets. New-agent creation provisions it atomically;
existing agents provision lazily before their first managed run. The schema-only
migration and public reads never provision existing agents. Private PKCS#8 PEM
material uses `local_encrypted`; public SPKI PEM and its SHA-256 key ID are readable
through `GET /api/agents/:id/identity` and the agent Identity section. Managed
processes receive the pair through runtime-only environment fields. See
[Agent cryptographic identity](AGENT-IDENTITY.md) for storage, runtime, and copy
semantics.

## 7.4 `goals`

- `id` uuid pk
- `company_id` uuid fk not null
- `title` text not null
- `description` text null
- `level` enum: `company | team | agent | task`
- `parent_id` uuid fk `goals.id` null
- `owner_agent_id` uuid fk `agents.id` null
- `status` enum: `planned | active | achieved | cancelled`

Invariant: at least one root `company` level goal per company.

## 7.5 `projects`

- `id` uuid pk
- `company_id` uuid fk not null
- `goal_id` uuid fk `goals.id` null
- `name` text not null
- `description` text null
- `visibility` enum-like text: `open | private`, default `open`
- `personal_owner_user_id` text null; unique with `company_id` when present
- `status` enum: `backlog | planned | in_progress | completed | cancelled`
- `lead_agent_id` uuid fk `agents.id` null
- `target_date` date null
- `env` jsonb null (same secret-aware env binding format used by agent config)

Invariant:

- project env is merged into run environment for issues in that project and overrides conflicting agent env keys before Paperclip runtime-owned keys are injected

Routine execution issues add a routine-scoped env overlay after project env and before Paperclip runtime-owned keys. Routine env uses the same secret-aware binding format, is stored on `routines.env`, is snapshotted in routine revisions, and resolves secret refs against the routine binding target so routine-owned secrets do not require direct bindings on the executing agent.

Project source repositories use the existing `project_workspaces` collection.
Each selected GitHub repository has a canonical `repo_url` and stable provider ID
in `metadata.githubRepositoryId`; the first workspace remains the execution default.
The board can select multiple repositories from its usable personal and shared
GitHub grants. Selection does not grant runtime credential access. Legacy workspace
URLs remain valid. Project creation and repository replacement are transactional.
See `doc/project-repositories.md` for the API and UI contract.

## 7.6 `issues` (core task entity)

Task creation accepts an omitted or blank title when the description contains a prompt.
The server stores the first 120 characters of its whitespace-normalized prompt as
a provisional title and sets `title_needs_generation`. The assigned agent receives
an early instruction to use `set_task_title` (or `PUT /api/issues/:id/title`) to
replace it with a concise title. `onlyIfProvisional: true` atomically preserves a
user or agent title already chosen, including concurrent edits. Explicit title
edits clear the marker. Naming is available in standard, ask, and planning modes;
it does not change status, ownership, or the full description. Title writes are
company-scoped and audited; agent callers must own the active run. Existing tasks
retain their titles and default to no generation request.

- `id` uuid pk
- `company_id` uuid fk not null
- `project_id` uuid fk `projects.id` null
- `project_workspace_id` uuid fk `project_workspaces.id` null
- `goal_id` uuid fk `goals.id` null
- `parent_id` uuid fk `issues.id` null
- `visibility` enum-like text: `open | private`, default `open`
- `privacy_root_issue_id` uuid fk `issues.id` null; private-boundary metadata
- `privacy_parent_issue_id` uuid fk `issues.id` null; downward access inheritance, including standalone run-created handoffs
- `origin_issue_id` uuid fk `issues.id` null, on delete set null; audit-only creation provenance (see below), never hierarchy or authorization
- `title` text not null
- `description` text null
- `status` enum: `backlog | todo | in_progress | in_review | done | blocked | cancelled`
- Task reads additionally expose read-only `displayStatus`: the lifecycle status, or `monitoring` for an agent-owned scheduled ordinary monitor wait with no active execution, locks, review participant or active recovery action. Board collection/search `displayStatus` filters and counts use the same projection before pagination. This field is not persisted and cannot authorize a status transition; existing `status` filters retain their lifecycle semantics.
- `priority` enum: `critical | high | medium | low`
- `review_policy` nullable enum: `anyone | not_creator | human_only`; null is equivalent to `anyone`
- `assignee_agent_id` uuid fk `agents.id` null
- `assignee_user_id` text null
- checkout/execution locks: `checkout_run_id`, `execution_run_id`, `execution_agent_name_key`, `execution_locked_at`
- `created_by_agent_id` uuid fk `agents.id` null
- `created_by_user_id` uuid fk `users.id` null
- identifier fields: `issue_number`, `identifier`
- origin fields: `origin_kind`, `origin_id`, `origin_run_id`, `origin_fingerprint`
- Creation stores the actor run in `origin_run_id` unless an explicit origin run is supplied. `GET /api/companies/:companyId/issues?createdFromIssueId=<uuid>` selects tasks whose `origin_issue_id` is that source task. Only for rows without a recorded `origin_issue_id`, it falls back to tasks created by runs bound to the source task, using native run issue identity or persisted legacy task context; a recorded origin suppresses that fallback, so the list agrees with `createdFrom`. Historical rows without an origin run may use their recorded creation activity; comments and shared creators do not establish provenance. Source, run, activity and result are company-scoped.
- Delegated follow-ups keep their structural parent. When an agent run bound to an ordinary execution task creates an issue and omits `parentId`, the server defaults `parentId` to that run's task and records `parentDefaultedFromRunIssue: true` on the `issue.created` activity. An explicit `parentId: null` keeps the task standalone. The default never applies to conversation runs (chat handoffs stay top-level), to watchdog follow-ups, to board/user creates, to a run task the agent may not mutate, when the default parent would create a delegation cycle with the requested assignee, or when the agent may not create a child under the default parent (for example a protected assignment policy without a grant); those requests stay standalone instead of failing. An explicitly requested parent is still subject to the ordinary assignment check. Structural parentage, creation provenance and blockers stay distinct: the default adds no blocker.
- Agent-created task trees are at most two levels (`MAX_AGENT_TASK_HIERARCHY_DEPTH`). When an agent, or automation acting for one (runner and project tools, chat suggestions, native delegation, accepted-plan decomposition, decision effects, plugins, external agents), would create or move a task to a third level, the server does not reject it: the task is placed under the requested parent's ancestor at the allowed depth, a sibling of the requester, and the create/update response and activity carry `parentAdjusted`. An agent move of a task that has its own children skips only the parent change (`reason: "has_children"`). The requester keeps blocking (`blockParentUntilDone` blocks the requester), workspace inheritance and privacy inheritance; provenance follows the `origin_issue_id` rule below. Placement never moves a task above a low-trust boundary root that contains the requester. The ancestor is written only when the caller authorized it and confirms it with `expectedParentId` (the issue routes, the runner `create_task` tool, and nested chat suggestions do); other callers get a standalone task instead (an unconfirmed move skips only the parent change), so no edge lands under an unchecked ancestor. Board users, watchdog and recovery machinery, channel-boundary placement and human-configured routines may nest to any depth; existing deeper trees stay valid and fully readable.
- `origin_issue_id` and `origin_run_id` are server-set only: the task the creating run was bound to (a chat included), otherwise the chat that handed the task off, otherwise the requested parent (before placement); and that run. Privacy still follows the requested parent. Because `origin_issue_id` is returned with the task, it is recorded only when it reveals nothing new: the task's own parent or privacy parent (already exposed on the task), or a fully public origin (open, outside private projects and subtrees, not hidden); otherwise it stays null and `createdFrom` resolves the source through the run with its access checks. They never change after create.
- `GET /api/issues/:id` returns `createdFrom` (`{ issue: { id, identifier, title, status }, run: { id, agentId } | null, agent: { id, name } | null } | null`): the task that created this issue, resolved from `origin_issue_id`, otherwise from the task the origin run was executing (`origin_run_id`, or for historical rows the run on the recorded creation activity). It is present whether or not `parentId` is set and requires that the viewer may read the source task. A recorded `origin_issue_id` is returned with `run` and `agent` null when no run created the task or the viewer may not see that run, so a null `run` is not missing provenance; a source resolved only through a run additionally requires that run to be visible. An unreadable, hidden-from-viewer or cross-company source yields `null`, indistinguishable from missing provenance.
- Relation lists can use `sortField=id&sortDir=asc&afterId=<uuid>` for stable pagination. The cursor excludes earlier IDs and cannot be combined with an offset or activity-based order.
- The streamlined task page's Tasks tab keeps two independent memberships: the existing subtask tree, and created tasks grouped by their current project (or No project). A created subtask appears in both. Only Subtasks has completion progress; groups collapse independently and unfinished tasks sort above finished tasks.
- `request_depth` int not null default 0
- `work_mode` text not null default `standard`; supported values:
  - `standard`: normal autonomous execution. Agents may investigate, edit files, create artifacts, and complete the task.
  - `ask`: answer-only execution. Agents may use tools for investigation or temporary scratch work, but the deliverable is an issue-thread answer; they must not write implementation code or produce an implementation plan.
  - `planning`: plan-only execution. Agents create or revise the plan without implementation work. Accepting a fresh confirmation for the issue's current `plan` revision atomically changes this mode to `standard`, so the continuation may implement the approved plan on the source issue.
- Harness-proposed plans: a native run's own proposed-plan surface (Codex plan collaboration mode `plan` item or `<proposed_plan>` block, Claude Code ExitPlanMode) emits the canonical `plan.proposed` event. A completed proposal is saved as the issue's `plan` document and gated by a `request_confirmation` bound to that revision, in `planning` and `standard` work mode alike. A `planning` run starts the harness in its native plan mode. Synchronization never changes the issue status mid-run; the run finalizer turns the pending confirmation into the review wait. An agent-initiated proposal on a `standard` issue leaves the work mode unchanged.
- Work mode is explicit persisted state. Titles, descriptions, and requested deliverables never select or change it. A `standard` task may deliver a requested plan, including a canonical `plan` document, and complete without entering `planning` mode. Existing explicit approval requirements still apply.
- `billing_code` text null
- `assignee_adapter_overrides` jsonb null
- `execution_policy` jsonb null
- `execution_state` jsonb null
- execution workspace fields: `execution_workspace_id`, `execution_workspace_preference`, `execution_workspace_settings`
- `started_at` timestamptz null
- `completed_at` timestamptz null
- `cancelled_at` timestamptz null
- `hidden_at` timestamptz null

Repository landing debt survives a change from `repository_delivery` to
`record_only` while an issue is open. The reclassification activity row records
`landingCheckOwed` and an outstanding/discharged disposition. Every existing-issue
done door, including automatic reconciliation backstops, rechecks that debt under
the issue-row lock and discharges it only in the transaction that accepts a close
with positive repository landing evidence. The proof's repository, base, and
branch binding is locked and checked before discharge. Merged-PR evidence must
cover the checked delivery head; an older merge on the same branch is insufficient.
Every positive debt-bearing proof records its immutable delivery head and source.
Before discharge, the close transaction rechecks that same remote or worktree
branch head under the issue/workspace locks; a detached checkout's HEAD is not
branch proof. GitHub credential requests, including secret-provider value
lookups, and the remote head lookup share one 15-second abort signal. Local
branch probes are bounded to 15 seconds.
Mismatch, expiry, or lookup failure refuses the close. The discharged marker
retains the head and repository/base/branch evidence. Database locks do not freeze
external Git refs. Carrier search, PR-detail requests, and content comparisons
also share one 15-second deadline.
Reopening and status-version changes never waive unpaid debt. The landing backstop
includes debt-bearing record-only cards without expiring the obligation.
A legacy reclassification row without a disposition, older than the issue's latest
accepted done transition, is settled history: it is ignored on read, never
rewritten. The close audit must record a non-done `_previous.status`; a repeated
done write is not a transition and cannot settle legacy debt. A later close audit
cannot settle explicit outstanding debt. A debt-bearing issue with no probe-able
repository/branch or merged PR is refused fail-closed; the refusal names the exits
(verify landing, or cancel).
An unavailable or malformed carrier-head lookup remains unverified and produces
the same HTTP 409 delivery refusal, including auth errors and rejected requests;
it must not escape as HTTP 500 or authorize a close.
Board acceptance of the final pending `native_completion_review` on an issue with
unpaid landing debt closes it only with server-verified landing proof (finalized
under the issue lock like the other doors) or, for legacy debt without a
`landingDebtDisposition` only, a nonblank `landingDebtCloseNote` on the accept
body, persisted with the board actor on the discharged row. Explicit debt stays
proof-only. Otherwise it refuses with HTTP 409 `done_transition_missing_delivery`.
The refusal offers landing proof for explicit debt; it offers a documented-close
note only when that board actor can use the legacy path. Accept doors that can
neither measure landing proof nor carry a close note (agent keys, external chat
and plugin-host chat accepts) get the same 409 code with a message directing a
board user to accept from the issue's review card in the board UI.
Acceptance, close, and discharge commit or roll back together.
Board tier-form bypass and delivery overrides cannot discharge this debt;
genuine record-only cards without debt retain their existing close behavior.
A repeated close of an already-`done` issue is refused with HTTP 409
`done_transition_already_done`, both on the unlocked read and again under the
issue row lock, so a racing close loser gets the same 409 and the first writer's
`completedAt` stands. The caller's comment is not appended; send a comment-only
PATCH instead. Each refused attempt writes an `issue.done_transition_refused`
activity row, but the thread refusal comment is posted once per completed state.
An owing reclassification also writes a system-owned
`issue.repository_landing_debt` marker linked to its source audit ID, without
agent/run foreign keys. A missing source event cannot make that outstanding marker
debt-free. Agent cleanup detaches actor/run foreign keys rather than deleting
landing-debt or accepted-done audit evidence. Company deletion removes the owing
issue and its evidence in one transaction. No-repository close rechecks use a
monotonic 15-second budget, so wall-clock adjustments do not cause false timeouts.

Board landing proof (SUP-25193). Some delivered cards have no other landing proof.
Such a card is not done or cancelled. Its execution workflow is completed, and
either at least one completed review stage names only users, or the card is
`record_only` with every stage approved or skipped and at least one completed
review stage whose latest durable decision is an approval recorded by an agent
participant of that stage (an agent-reviewed card). The approving agent must not
be the card's executor, assignee, return assignee, delivery author or creating
agent, and the board must not have recorded the decision in its place. An old
board-user approval, a self-review and a stage with no participants do not
qualify. The approving decision must also be bound to the merged pull request:
its recorded `delivered_head_sha` must equal the pull request head the server
verified live, and its recorded `review_round_started_at` must equal the start
of the review round in which that stage completed, which the execution state
records per stage in `completedStageRounds` (keyed by stage id, carried forward
as later stages arm and complete). When the state records no round for that
stage (a card completed before rounds were recorded), the proof is refused 409
`landing_proof_not_applicable` (fail closed, no guess); the board then closes the
card through its own board route. An unbound, legacy, old-head or old-round decision does not qualify.
The pull request must have been opened from the card's own repository, not a
fork or a head with no readable repository (a deleted fork), and its live base branch must be the card's control-plane base branch
(`landing_proof_repo_identity_mismatch`, `landing_proof_not_on_base`). It records no
`deliveryIdentity`. For such a card a board actor may call
`POST /api/issues/:id/landing-proof` with one merged pull request in the card's
project repository, its merge or head commit, and a reason. An agent key is
refused with 403, including the assignee or the lease holder. The proof is
debt-only. It answers outstanding repository landing debt and never overrides
another done-guard refusal, such as an execution-workspace branch ahead of base
with no merged PR or a foreign branch. When the card owes no landing debt, or the
done guard refuses the close for such another reason, the call is refused 409
`landing_proof_cannot_close` and nothing is recorded. The server verifies
the proof live against GitHub before it records anything. The PR must be merged,
the supplied sha must match the PR, the repository must be the card's project
repository, and the merge commit must be contained in the card's control-plane
base branch. The live repository identity must be the card's repository. GitHub
must resolve the name to the same full name, so a renamed or transferred
repository is refused. The PR's base repository must carry the same immutable
repository id. The attach records that id, and the close re-checks it
(`landing_proof_repo_identity_mismatch`). The PR must be this card's own
delivery, shown by evidence the board wrote. A `pull_request` work product on
the card counts only when its create and update activity rows all name a board
user, and the work product the attach creates never counts. The merge sweep's
merge record (a `system` `pr-delivery` update to status `merged`) does not count
against a board link; any other non-board update does. A board user's comment on
the card that names the PR also links it. A head or merge commit recorded on
such a board-written work product also ties the PR, when that commit is the PR
head or merge commit or is one of the PR's own commits. Evidence an
agent can write does not count: an agent can link a PR to its own card, and the
active run writes the card's delivery identity, so a link or comment from an
agent, a server fan-out row and `executionState.deliveredHeadSha` are not ties.
A head branch name is not a tie, because any pull request can carry the card
identifier in its branch name. Otherwise the call is refused
`landing_proof_not_card_delivery`. The close re-checks this tie
too.
A failed check is a typed 4xx refusal. `landing_proof_not_on_base` means a
readable compare showed the merge commit outside the base branch. A network
error, a non-OK GitHub answer or an unresolvable base branch is
`landing_proof_unverifiable`, which may succeed on retry. A success records an
`issue.landing_proof_attached` activity row and a `pull_request` work product.
The call is idempotent for retries: the same evidence again returns 200 with
`replayed: true` and writes nothing.
Attaching discharges no debt. Only a board close accepts the proof, including
board acceptance of the final pending `native_completion_review`. That close
re-verifies the latest attached proof on its door, and again under the issue-row
lock with the same 15-second bound. The debt rows are discharged in the
transaction that accepts the close, with source `board_merged_pr`, the merge
commit, the PR number and the proof activity ID. Other agent and backstop close
doors do not accept the proof.

One more shape may take the proof: a `record_only` card with no
`deliveryIdentity` whose execution workflow is pending only on its final agent
review stage. Every other stage is approved or skipped, and the current
participant is an agent participant of that stage that is not the card's
executor (return assignee, delivery author or creating agent). The board may
attach the proof while that stage is pending. The attach then measures the close
as that reviewer's approval, so the stage it decides does not count as missing;
every other done-guard refusal still applies. Only that reviewer's approval of
that stage, which completes the workflow, may then close the card on the
board-attached proof, through the status PATCH or the review-approval comment.
It re-verifies the proof exactly as a board close does. The proof must be
attached before the approval; an approval with no attached proof is refused and
records nothing. Such cards record no delivered head, so the reviewer names
none: the server stamps the approval's decision row (`deliveredHeadSha`) with
the full 40-hex merged pull request head of the verified attached proof. Under
the issue-row lock the close re-verifies the attached proof and refuses unless
it is the same proof activity, with the same merge commit and the same head as
the stamp. A proof replaced or changed after the approval, or one that fails
re-verification, refuses the close. The reviewer cannot
attach or supply a proof. The executor, a non-final stage approval and every
other agent close still refuse with `done_transition_missing_delivery`.

For a terminal approval, `execution_state.approvalStatus.finalDelivery` binds
the approving decision to its certified pull request and head, including when
the decision comes from a final-stage escalation. Publish outcomes retain this
binding, including failed first publishes. Board stamp recovery and the
approval-status reconciler may publish without a delivery receipt only when
that binding matches the current decision and the same PR. Legacy or mismatched
bindings require a board delivery receipt. An existing receipt for the PR must
still authorize the published head. A later head on the certified PR may be
re-stamped only after Guard A verifies unchanged content.

The board-close declaration, bypass, and shadow-activity contract is documented
in [`docs/api/issues.md`](../docs/api/issues.md).

### Board record-only disposition

A write-capable board operator can call
`POST /api/issues/{id}/record-only-disposition` with
`{disposition: "close_record_only" | "cancel_record_only", reason, expectedStatusVersion}`.
The reason is required, trimmed, nonblank and limited to 4,000 characters. Read
the issue first for its status version. Agents, read-only board keys and inactive
or viewer company members cannot use this route; local operators and instance
administrators retain their existing board authority.

Only stored `record_only` cards in `todo`, `in_progress` or `blocked` that have
their own isolated execution workspace qualify; a card without one is refused.
Unpaid landing debt, delivery receipts, linked repository work, queued, running or
scheduled-retry work tied to the card or its workspace, or a stale status version
refuse without changing the card. The operator waits for or cancels that work
first; this route cancels no run. This route never changes
the delivery requirement and never discharges landing debt.

The status (`done` or `cancelled`), reason comment, the ordinary `issue.updated`
and `issue.comment_added` activities and the disposition audit commit together. A pending execution stage state
is cleared and a scheduled monitor is cleared as on a terminal close. Shared or borrowed workspaces refuse. The card's own isolated execution
workspace follows the ordinary terminal-close lifecycle: the route leaves the row
open for the terminal workspace sweep, which archives it after its usual cooldown
and safety checks. As after an ordinary close of a clean worktree with no pull
request, services are stopped and the worktree removed only when clean-worktree
reclaim is enabled; otherwise the archive keeps both. Reusable sandbox leases and parent and dependent
wakes, recovery actions, routine runs and agent goals also behave as after an
ordinary terminal close. The audit records
the actor, reason, workspace and before/after status versions; done dispositions
also enter the existing board-bypass tier census and follow the board-close
shadow contract linked above. The board's disposition does
not create a review decision, repository delivery or tier evidence. It does not
call the delivery guard or alter the review ladder. Existing required human
quality-review checks still apply. The board UI action is a separate follow-up;
this feature is API-only.

Separately, when an approved review decision carries a `record_only` card to
`done` without a close-timed tier declaration, the done-transition guard emits
an `issue.record_only_disposition` activity whose details include
`disposition: "close_record_only"` and `afterStatus: "done"`. That activity and the terminal
status transition commit atomically: if the required activity cannot be
written, the review decision, close comment and status change roll back. The
allowed-close tier-skip row for that close rides the same transaction; the
delivery-guard skip row is a post-commit best-effort write, so a rejecting
write leaves done, disposition and tier skip in place while the close still
returns success. This provides the
evidence row the external board census rule reads; no file in this repository
consumes that row for audit counting (repo-wide search finds only writers and
this note). This automatic evidence does not replace or invoke the board-only route
above.

### Conditional first review entry for recorded deliverables

`PATCH /api/issues/{id}` accepts an entry-only `reviewEntryPrecondition` with
`status: done` and one inline submission `comment`. No other mutation may ride
that request, including `doneTier`, classification, policy, assignment or delivery
identity. The operation must leave the issue `in_review` at its first pending
independent review stage. It is not a close, review decision, approval stamp,
acceptance ruling or waiver of repository landing debt.

The strict request pins:

```json
{
  "status": "done",
  "comment": "Submit the recorded summary for independent review.",
  "reviewEntryPrecondition": {
    "kind": "noRepositoryDelivery",
    "expectedStatusVersion": 7,
    "expectedExecutionWorkspaceId": "<workspace UUID>",
    "expectedExecutionPolicy": {},
    "expectedExecutionState": null,
    "entryRulingRevisionId": "<revision UUID>",
    "artifact": { "documentKey": "summary", "revisionId": "<revision UUID>" }
  }
}
```

Use the exact stored policy and execution state from the issue read, not the
illustrative empty policy above. The current assignee must submit the request.
An agent must own the issue's live execution and checkout run. The issue must
already be `record_only`, with a never-entered ladder, an eligible independent
reviewer, no linked repository delivery and no outstanding landing debt.
The current `entry-ruling` revision must be substantive and independently authored.
The current reviewed document revision must be separate from that ruling.

A card whose deliverable is its own issue document (for example `ruling`) uses
this same request: `artifact` names that document and its current, non-empty
revision (SUP-25922). The independent `entry-ruling` stays required, so the
card's own agent cannot authorize its own review entry. An `entry-ruling` with
any revision by the submitting actor refuses with
`review_entry_precondition_failed`. A `shared_workspace` row refuses with
`review_entry_workspace_not_isolated`, even when the card owns it and it is
clean. Its other writers take no lock, so a write after the final check and
before the status commit would leave a stale clean proof. The server measures
the base and head SHAs itself. The request schema is strict, so a client SHA or
cleanliness claim is refused with 400. Both proof kinds record `kind`, `baseSha`,
`headSha` and the artifact `documentKey`. The `noRepositoryDelivery` kind also
records the local worktree snapshot; `defaultBranchLanding` records the forge
refs digest and capture time instead. The `issue.review_entry_accepted` activity
records `kind`, `baseSha` and `headSha`.

Use `kind: defaultBranchLanding` for a forge-only proof that the recorded
workspace branch and card-named refs have landed on the project default branch.
The server measures before locking the issue, then re-reads the issue, workspace,
ruling and branch-attribution records, attests the owning run and rechecks the
forge digest and base SHA inside the status-write transaction. Provider failures,
including credential refusals and malformed replies, return
`review_entry_published_base_unavailable`, not `review_entry_repository_work_owed`.
The latter means the forge positively identified unlanded work.

**Limit:** this kind never reads the local clone or scans local writers. It
cannot detect local-only unpushed work; dirty, missing or divergent local clones
do not refuse entry. It does not replace the repository checks at terminal close.
The following local-tree and writer checks apply only to `noRepositoryDelivery`.

Only the card's own active, managed isolated Git worktree is supported.
Entry is checked, optimistic admission: the server observes the tree and its
possible writers and refuses what it sees, but it does not exclude writers.
Inside the locked transaction the server resolves the physical path (realpath and device:inode, including
aliases) of every possible local writer across companies: live local execution
workspaces, project workspaces of non-archived projects (not remote-managed),
live non-adapter-managed runtime services, live operations and queued/running
runs outside remote environments. It refuses another card, workspace or run
sharing that directory, a directory inside it, or an ancestor directory from
which it can write the tree. Only the card's own project-workspace binding is
exempt metadata; a live run or another workspace at that primary checkout is
still a writer. Missing suffixes are resolved component by component, following
each symlink target before consuming a later `..`. A missing path overlapping the
worktree refuses. A dangling link or other resolution error refuses with
`review_entry_workspace_unverified` when a resolved hop or target's deepest
existing ancestor reaches the managed projects root. Outside links into that
root are not an escape; genuinely outside links and targets do not block.
Concrete managed-tree aliases remain cross-company blockers. Valid broad
ancestors at or above the managed projects root constrain their own company only,
so another company's `/` configuration is not an invisible instance-wide blocker.
`review_entry_workspace_not_isolated` names the remedy: provision an isolated
worktree for this card. A `project_primary` directory cannot qualify, even clean.
A `record_only` card created with no workspace mode, selection or inherited
workspace is provisioned into its own isolated `git_worktree` at create time
(SUP-26008), because the assignee cannot reprovision during a live run. This
applies only when the project policy is enabled, allows issue override, does
not already default to isolation, names no strategy other than `git_worktree`,
and the project workspace is Git-backed; otherwise the project default stands.
Project-scoped summary-generation cards do not run in the project's shared checkout.
They use `agent_default` only when that realized cwd is outside a Git repository
and the preference can be stored. Otherwise the creator binds a dedicated non-Git
directory before assigning the card. If that directory is later removed, the next
wake restores a fresh non-Git directory on the same workspace row. It does not
bind the shared checkout. This does not change the project's workspace policy
or migrate cards that already finished. Ordinary preparation preserves cleanup
ownership only when the stored row is runtime-created, carries the summary marker,
and its canonical path remains inside the summary temporary namespace; it never
promotes an unowned row. Archiving and the archived-workspace sweep remove both
the directory and row only under those same conditions after the source issue is
`done` or `cancelled` and no run is active. Archiving still succeeds while the
source is nonterminal or its run remains active, but retains the directory and
row. Restoration and reclamation are serialized by the workspace lifecycle lock.
Provisioning an isolated Git worktree records the canonical Git admin-directory
pathname and device/inode in workspace metadata; reuse retains that baseline,
never learns a replacement from mutable Git files. Ordinary agent keys cannot
set it. Legacy workspaces without it refuse entry with
`review_entry_workspace_unverified` and
must be reprovisioned. This change does not edit or migrate live routines.

The owner yields its isolated directory while its conditional PATCH runs.
This is a sole-owner local-worktree contract, not a privileged host freeze or a
claim that database locks fence host filesystem writers or other database
writers. Do not use it for shared folders or out-of-band writers. The
transaction bounds lock waits, locks the issue row, then row-locks the workspace
binding, ruling, owning run, artifact and reviewer rows in one fixed order.
Ordinary workspace, runtime-service, operation and run writers take no
review-entry lock and never refuse one another; row-lock contention on the
entry's own rows fails closed as `review_entry_workspace_busy`. Disjoint
admissions, including different worktrees of one checkout, remain concurrent.

Accepted residual: a writer can start on, or write to, the card-owned isolated
worktree after the final in-transaction check and before commit. The receipt
records the state observed at that check; it is neither an exclusion guarantee
nor close evidence.

Each linked-worktree admin directory must have a bounded regular `gitdir`
back-pointer and a consistent forward `.git` pointer to the same admin-directory
device/inode. Entry requires the submitting admin pathname and device/inode to
match its provisioned baseline, including at the locked fingerprint recheck.
Rewriting both pointers to borrow a sibling's index/HEAD refuses even if the old
registration is prunable or removed. Another registration's HEAD symref to the
submitting branch also refuses. A deleted sibling on an independent branch may
remain registered: its missing linked `.git` target (ENOENT) is skipped after the
HEAD check. Other unreadable or inconsistent registrations fail closed, and the
submitting tree always needs its valid back-pointer. Relative pointers resolve
against their containing directory, as Git does.

Accepted filesystem residuals: tracked-file hardlinks can alias bytes outside
the tree. A copied worktree directory or a hand-written `.git` file outside the
registration mapping can share the submitting admin directory, index, HEAD or
branch (through a hand-written admin directory whose `commondir` names the
managed common directory) without a path overlap or a changed provisioned
identity. Entry does not discover these unregistered aliases. These limits do not provide an exclusion guarantee.

GitHub credentialed reads pin the project's published base to a commit before
the transaction. Every checked tip must be positively covered by that base;
local default refs, equal trees and synthetic merge histories are not authority.
The issue-locked transaction rechecks classification, debt, policy/state, owning
run, repository binding, pinned revisions and observed writers and recomputes
the ordinary stage transition. The full hardened clean/index/ignored-file,
branch-attribution and `git fsck --strict` proof runs before the transaction;
inside it a cheap recheck requires the same HEAD, branch, Git admin identity, index
digest, refs digest and status-manifest digest (porcelain status plus the allowed
ignored entries), under one 15-second Git budget. A provider refusal keeps its typed code
(`review_entry_repository_work_owed`, `review_entry_published_base_unavailable`);
a tip the provider does not know (404/422 compare) is owed repository work.
A `refs/tags/*` ref is admitted only when its peeled target is a commit reachable
from the provider-attested compared tips (or from the pinned published base when
that commit exists locally), checked in one batched traversal against private
snapshot metadata; a provider base newer than the local clone does not block a
tag already in proven ancestry. Any other tag,
and any private ref outside branches, remote-tracking refs and covered tags
(including a sibling worktree's `refs/stash`), refuses with
`review_entry_git_refused`. Ownership is never inferred from equal content.
Disclosed residuals: the refs digest and locked recheck cover the whole shared
common Git directory, so a sibling worktree's commit or fetch between capture and
the transaction yields a retriable `review_entry_git_changed`, and a sibling
`refs/stash` keeps refusing until it is removed.

The handoff, submission comment, `issue.review_entry_accepted` activity and
append-only `issue_review_entry_receipts` row commit together. The response
includes `reviewEntryReceiptId`, also with `Prefer: return=minimal`.
`GET /api/issues/{id}/review-entry-receipts` is an ordinary company-scoped evidence
read. It retains the immutable ruling and artifact revisions, actor/run, before
and after versions, selected reviewer, repository/base identities and bounded Git
snapshot digests. `capturedAt` and `recordedAt` are capture and transaction-write
times, not an external clock's assertion of the exact commit instant.
Receipt and pinned revision content updates/deletes are refused by the database;
foreign-key `SET NULL` of a revision's run/agent provenance still applies.
Deleting a company, issue or document whose evidence a receipt retains returns
409 `review_entry_receipt_retained` with the receipt ID before any delete work.
As with the release-assurance ledger, a serving role cannot truncate it;
privileged database administration remains outside the append-only guarantee.

A stale, busy or unverified request returns a typed `review_entry_*` conflict
without a successful receipt, inline comment or handoff. If the transport outcome
is unknown, read the issue and receipts before deciding what to do; never resend
without the precondition. A receipt cannot be consumed again after reopening,
changes requested, policy edits or reassignment. Revised-artifact resubmission
uses the existing review workflow. Final closure still needs fresh, lawful Tier
evidence and all existing landing checks; an entry receipt is not that evidence.

`GET /api/issues/{id}/review-entry-blockers` is a board-operator diagnostic for an
active isolated-worktree binding. Local/instance operators and active non-viewer
company board members may read it; viewer sessions and read-only board keys may
not. It lists this company's blockers using admission's liveness and physical-path
predicates: source table, row id, recorded path (null for an issue/workspace claim),
code and reason. Broad root ancestors are company-scoped; concrete managed-tree
writers are still checked across companies without exposing foreign IDs or paths.
The read performs no Git command/provider proof, locking or mutation and grants
no admission token.

For a stranded pending execution-policy review/approval stage whose recorded
agent participant is not its assignee, a board actor authorized to assign to
that participant may call `POST /api/issues/{id}/restore-participant` with
`expectedAssigneeAgentId` (nullable), `expectedStatus`,
`expectedStatusVersion`, and `expectedPendingParticipantAgentId`. The issue
must be `in_review` or `blocked`; `blocked` keeps its pending stage intact.
The pending stage id, index, type, and agent participant must match the stored
execution policy. Completed/skipped stages, stages with an approved decision,
removed agent memberships, issues with a fixed conversation identity (409) or
a bound external chat channel (409, as ordinary assignment refuses), and
participants who would approve their own created/delivered/return-assignee work
or make a review stage self-satisfying are ineligible. An unfinished goal or
pending goal-control action for the previous assignee also returns 409: the
ordinary goal-stop helper may enqueue an offline wake and cannot be called by
this no-wake repair. Goal actions recheck ownership under the issue-row lock.

A row-locked compare-and-set refuses stale values or any pending interaction,
active recovery action, live run, checkout/execution lock, or unavailable
participant with 409. The transaction first row-locks the issue's queued,
running, or scheduled-retry `heartbeat_runs` rows (ordered by id), then the
issue row, matching the finalizer's lock order; recovery-action upserts acquire
the same issue-row lock before writing. No table lock is taken. Native restart
recovery locks the issue before a run and has a 1-second per-lock timeout; an
overlap may invert these orders. If recovery times out or deadlocks on a lock,
it retries that candidate once in a fresh transaction. A second lock conflict
defers only that issue and schedules three fast recovery passes with
1-, 2-, and 4-second delays; each pass rechecks the same run's eligibility and
locks before claiming. Exhaustion logs an error and persists one error-level
`native.recovery.transition` run event (`reason: lock_retry_exhausted`) for
board inspection. A candidate that remains lock-conflicted is retried every
5 seconds after the fast-retry cap until it becomes eligible to claim or its
eligibility changes; the cap alert is not a permanent liveness stop. Deferral
never aborts startup, and a rolled-back attempt never reports a run failure
or grants provider authority.

A successful recovery claim continues through the existing `executeRun`
dispatch path; these retry rules do not make the claim a no-work terminal step.

Restore sets a 250ms transaction-local lock timeout. On SQLSTATE `55P03` or
`40P01`, it returns 409 with top-level `code` and `details.code` both equal to
`"participant_restore_lock_busy"`, `details.retryable = true`, and
`Retry-After: 1` (seconds), with no partial assignment.
Other 409 eligibility conflicts do not carry that retry signal.
After the issue lock and immediately before changing the assignee, a second
live-run read refuses a run committed while the repair waited for that lock.

Heartbeat wakeup requests whose only issue binding is
`contextSnapshot.paperclipIssue.id` (a valid UUID in the agent's company) stay
unscoped, with task key and run context unchanged. Queued-run admission locks
the issue row, before the agent lock, through insertion, then refuses the
former owner if the pending stage now belongs to another assignee/participant.
The same-scope coalescing branch locks the candidate run and nested issue in
one transaction through its context update and receipt; it refuses a stale
former-owner binding. `scheduleBoundedRetryForRun` likewise locks a valid nested
issue id before inserting the retry and rechecks pending-stage ownership under
that lock. Valid non-UUID nested values remain outside these issue-row locks.
The provider-quota escalation rechecks a pending stage under the issue lock
after its action upsert, resolves a stale action minted against a now-restored
participant, and its monitor locks the issue through any retry insertion.
`self-declared-run.ts` updates the issue status to `in_progress` while requiring
the old assignee before its separate run insert; this atomic status/assignee
predicate excludes an eligible restore in either order.
The disposition sweep excludes delayed repair retries for a pending execution
stage: `collectDispositionRepairSourceState` recognizes `execution_stage` as a
durable waiting path, and an already-active action is refused by restore.
The delayed disposition insert independently locks the issue row through its
receipt and run write, rechecking the source assignee and terminal status so
a stale scheduler snapshot cannot insert a former-owner run after restoration.
A hand-run operator `heartbeat_runs` SQL insert is the named residual
race: it bypasses issue-row admission after restore's final read, and this
operation installs no trigger, revokes no write privileges, and promises no
exclusivity against that SQL session, unbound runs, or unsupported binding
formats. Application writers insert a live run through `insertLiveRun`, which requires an `IssueLockToken` from `lockIssueForLiveRunInsert` in the same transaction, or an explicit `UnboundLiveRun` or `StatusCasProof` exemption. No database trigger is installed. Raw SQL, the unbound exemption, and unsupported bindings remain outside that guarantee.
The observed interleavings and admission limits are recorded in
`doc/restore-participant-assurance.md`.

The operation changes only the agent assignee (and `updatedAt`) and logs the
before/after assignment
atomically. The status and status version remain unchanged (the version
advances only when status changes); execution state, stage identity,
pendingSince, and decisions remain untouched. It never arms, approves,
rejects, re-arms, or wakes the stage, and
it does not repair cards with active recovery or interactions.

Invariants:

- single assignee only
- task must trace to company goal chain via `goal_id`, `parent_id`, or project-goal linkage
- `in_progress` requires assignee
- an `in_review -> done | cancelled` verdict is authorized against the current review policy while the issue row is locked; a policy change in the same request or a concurrent request cannot relax that verdict gate
- accepting or rejecting the review-confirmation interaction locks the issue row before resolving the interaction and reauthorizes against the current review policy in that transaction
- accepting a fresh `request_confirmation` for the current issue's `plan` revision changes `work_mode = planning` to `work_mode = standard` in the same transaction as the accepted interaction; the existing agent-return transition also moves an eligible `in_review` issue to `todo` without changing its agent owner
- while a restrictive review policy is stored, changing it requires an actor who is allowed by that row-locked policy
- the transition into `in_review` and its requester activity record commit atomically, including transitions without an explicit review-interaction binding
- terminal states: `done | cancelled`

## 7.7 `issue_comments`

- `id` uuid pk
- `company_id` uuid fk not null
- `issue_id` uuid fk `issues.id` not null
- `author_agent_id` uuid fk `agents.id` null
- `author_user_id` uuid fk `users.id` null
- `body` text not null

## 7.7.1 `issue_access_grants`

- `issue_id` uuid fk `issues.id` not null
- `subject_type` enum-like text: `user | agent`
- `subject_id` text not null
- `source` enum-like text: `explicit | assignment | project`
- `granted_by_user_id` text null
- `granted_by_agent_id` uuid fk `agents.id` null
- `created_at` timestamptz not null
- `revoked_at` timestamptz null

An issue is readable when it is open outside a private project, the actor is an implicit principal (`responsible_user_id`, `created_by_user_id`, `assignee_user_id`, or current `assignee_agent_id`), the actor has an unrevoked grant on the issue or a private ancestor, or the actor is an access member of its private project. This is one canonical predicate shared by detail, list, count, search, and run-derived reads. Instance administrators retain platform-wide access; company owner/admin roles do not imply private-issue read access. Sharing a child covers that child and descendants; ancestors and siblings require separate access. Agent reads also require the responsible user to qualify. A private parent protects existing and newly created descendants; making a parent public does not publish private descendants.

## 7.7.2 `project_access_members`

Authorization membership for private projects, distinct from the personal-sidebar `project_memberships` table:

- `id` uuid pk
- `company_id` uuid fk `companies.id` not null
- `project_id` uuid fk `projects.id` not null
- `subject_type` enum-like text: `user | agent`
- `subject_id` text not null
- `created_at` timestamptz not null
- unique `(project_id, subject_type, subject_id)`

Private projects are absent from list and search results for non-members, and direct reads return `404`. An issue-level grant can still expose its issue without exposing the containing project. A user's `My private tasks` project is created lazily and concurrency-safely on their first unprojected private task; the owning user is its initial and non-removable project member. An agent-created private root also grants that creator issue-level access while retaining the responsible user as the human principal.

## 7.8 `heartbeat_runs`

- `id` uuid pk
- `company_id` uuid fk not null
- `agent_id` uuid fk not null
- `issue_id` uuid fk `issues.id` null; first-class binding for issue-scoped run confidentiality
- `invocation_source` enum: `scheduler | manual | callback`
- `status` enum: `queued | running | succeeded | failed | cancelled | timed_out`
- `started_at` timestamptz null
- `finished_at` timestamptz null
- `error` text null
- `external_run_id` text null
- `context_snapshot` jsonb null

`GET /api/issues/:id/runs` returns at most the 100 newest runs linked by
`context_snapshot.issueId` or issue activity. It orders by run creation time
descending and summarizes usage/result fields after selecting the matching run
IDs; older runs are not included in this thread response.

## 7.9 `cost_events`

- `id` uuid pk
- `company_id` uuid fk not null
- `agent_id` uuid fk `agents.id` not null
- `issue_id` uuid fk `issues.id` null
- `project_id` uuid fk `projects.id` null
- `goal_id` uuid fk `goals.id` null
- `billing_code` text null
- `provider` text not null
- `model` text not null
- `cost_status` text not null default `reported`; `unpriced` when usage exists but no price was reported
- `input_tokens` bigint not null default 0
- `cached_input_tokens` bigint not null default 0
- `output_tokens` bigint not null default 0
- `cost_cents` int not null
- `occurred_at` timestamptz not null

Invariant: each event must attach to agent and company; rollups are aggregation, never manually edited.

## 7.10 `approvals`

- `id` uuid pk
- `company_id` uuid fk not null
- `type` enum: `hire_agent | approve_ceo_strategy | budget_override_required | request_board_approval`
- `requested_by_agent_id` uuid fk `agents.id` null
- `requested_by_user_id` uuid fk `users.id` null
- `status` enum: `pending | revision_requested | approved | rejected | cancelled`
- `payload` jsonb not null
- `decision_note` text null
- `decided_by_user_id` uuid fk `users.id` null
- `decided_at` timestamptz null

## 7.11 `activity_log`

- `id` uuid pk
- `company_id` uuid fk not null
- `actor_type` enum: `agent | user | system`
- `actor_id` uuid/text not null
- `action` text not null
- `entity_type` text not null
- `entity_id` uuid/text not null
- `details` jsonb null
- `created_at` timestamptz not null default now()

## 7.12 `project_memberships` + `agent_memberships`

Per-user project/agent membership is personal visibility state for board users. It only controls whether a resource appears in the current user's sidebar; it must not grant or revoke access to all-pages, detail pages, selectors, assignment flows, search, or existing permissions.

`project_memberships`:

- `id` uuid pk
- `company_id` uuid fk `companies.id` not null
- `project_id` uuid fk `projects.id` not null
- `user_id` text not null
- `state` enum-like text: `joined | left`
- `created_at` timestamptz not null default now()
- `updated_at` timestamptz not null default now()
- unique `(company_id, user_id, project_id)`

`agent_memberships` mirrors the same shape with `agent_id` instead of `project_id` and unique `(company_id, user_id, agent_id)`.

Invariants:

- Missing membership rows mean `joined` for backward compatibility.
- Mutations are board-user-only `/me` operations; agent API keys are rejected.
- Viewer-role board users may update only their own membership rows through the narrow self-service helper.
- Target project/agent ownership is checked against the path company before mutation.
- Successful state changes write `resource_membership.joined` or `resource_membership.left` activity entries.

## 7.13 `company_secrets` + `company_secret_versions`

- Secret values are not stored inline in `agents.adapter_config.env`.
- Agent env entries should use secret refs for sensitive values.
- `company_secrets` tracks identity/provider metadata per company.
- `company_secret_versions` stores encrypted/reference material per version.
- Default provider in local deployments: `local_encrypted`.

Operational policy:

- Config read APIs redact sensitive plain values.
- Activity and approval payloads must not persist raw sensitive values.
- Config revisions may include redacted placeholders; such revisions are non-restorable for redacted fields.

## 7.14 Required Indexes

- `agents(company_id, status)`
- `agents(company_id, reports_to)`
- `issues(company_id, status)`
- `issues(company_id, assignee_agent_id, status)`
- `issues(company_id, parent_id)`
- `issues(company_id, project_id)`
- `cost_events(company_id, occurred_at)`
- `cost_events(company_id, agent_id, occurred_at)`
- `heartbeat_runs(company_id, agent_id, started_at desc)`
- `heartbeat_runs(company_id, issue_id, created_at)`
- `approvals(company_id, status, type)`
- `activity_log(company_id, created_at desc)`
- `assets(company_id, created_at desc)`
- `assets(company_id, object_key)` unique
- `issue_attachments(company_id, issue_id)`
- `company_secrets(company_id, name)` unique
- `company_secret_versions(secret_id, version)` unique
- `project_memberships(company_id, user_id)`
- `project_memberships(company_id, user_id, project_id)` unique
- `agent_memberships(company_id, user_id)`
- `agent_memberships(company_id, user_id, agent_id)` unique

## 7.15 `assets` + `issue_attachments`

- `assets` stores provider-backed object metadata (not inline bytes):
  - `id` uuid pk
  - `company_id` uuid fk not null
  - `provider` enum/text (`local_disk | s3`)
  - `object_key` text not null
  - `content_type` text not null
  - `byte_size` bigint not null (safe integer byte count in the API)
  - `sha256` text not null
  - `original_filename` text null
  - `created_by_agent_id` uuid fk null
  - `created_by_user_id` uuid/text fk null
- `issue_attachments` links assets to issues/comments:
  - `id` uuid pk
  - `company_id` uuid fk not null
  - `issue_id` uuid fk not null
  - `asset_id` uuid fk not null
  - `issue_comment_id` uuid fk null
- V1 attachment serving contract:
  - Default upload allowlist includes common images, PDF, plain text/markdown/JSON/CSV/HTML, ZIP, and video artifacts (`video/mp4`, `video/webm`, `video/quicktime`).
  - Attachment reads are company-scoped and expose stable path metadata: `contentPath`/`openPath` for inline-safe viewing and `downloadPath` for forced download.
  - Inline-safe responses use `Content-Disposition: inline`; unsafe types and explicit download requests use `attachment`.
  - Script-capable content such as HTML is always served as an attachment with `X-Content-Type-Options: nosniff` and a sandboxed, deny-by-default CSP; it is never rendered inline on the Paperclip origin.
  - The board can fetch bounded HTML source for a rich preview in an opaque-origin iframe (`sandbox="allow-scripts"`, without `allow-same-origin`). A trusted CSP precedes artifact markup and blocks remote subresources, API connections, forms, and embeds. Rendered/raw icons sit beside Download. Workspace HTML previews return UTF-8 inside JSON under the existing text limits. See `doc/html-artifact-previews.md`.
  - Video attachments are inline-safe and support single `Range: bytes=start-end` requests with `206`, `Content-Range`, and `Accept-Ranges: bytes` for browser playback/seeking.
- Attachment-backed artifact work products use `type: "artifact"`, `provider: "paperclip"`, and metadata with `attachmentId`, `contentType`, `byteSize`, `contentPath`, `openPath`, `downloadPath`, and optional `originalFilename`.
- Workspace-only file references use work product `metadata.resourceRef` with `kind: "workspace_file"`, `issueId`, `workspaceKind` (`execution_workspace` or `project_workspace`), `workspaceId`, `relativePath`, optional `line`/`column`, and `displayPath`. These references point at files in a workspace; they do not replace attachment-backed artifacts for deliverables that must be inspectable without workspace access.

## 7.15 `documents` + `document_revisions` + `issue_documents`

- `documents` stores editable text-first documents:
  - `id` uuid pk
  - `company_id` uuid fk not null
  - `title` text null
  - `format` text not null (`markdown`)
  - `latest_body` text not null
  - `latest_revision_id` uuid null
  - `latest_revision_number` int not null
  - `created_by_agent_id` uuid fk null
  - `created_by_user_id` uuid/text fk null
  - `updated_by_agent_id` uuid fk null
  - `updated_by_user_id` uuid/text fk null
  - `locked_at` timestamptz null
  - `locked_by_agent_id` uuid fk null
  - `locked_by_user_id` uuid/text fk null
  - Locked documents are immutable until unlocked. Board operators can lock/unlock; agent writes to a locked key create a new issue document with a derived key instead of overwriting the locked document.
- `document_revisions` stores append-only history:
  - `id` uuid pk
  - `company_id` uuid fk not null
  - `document_id` uuid fk not null
  - `revision_number` int not null
  - `body` text not null
  - `change_summary` text null
- `issue_documents` links documents to issues with a stable workflow key:
  - `id` uuid pk
  - `company_id` uuid fk not null
  - `issue_id` uuid fk not null
  - `document_id` uuid fk not null
  - `key` text not null (`plan`, `design`, `notes`, etc.)

## 7.16 Current Implementation Addenda

The current implementation includes additional V1-control-plane tables beyond the original February snapshot:

- Issue structure and review: `issue_relations` for blockers, `labels`/`issue_labels`, `issue_thread_interactions`, `issue_approvals`, `issue_execution_decisions`, `issue_work_products`, `issue_inbox_archives`, `issue_read_states`, and issue reference mention indexes.
- Execution and workspace control: `execution_workspaces`, `project_workspaces`, `workspace_runtime_services`, `workspace_operations`, `environments`, `environment_leases`, `agent_task_sessions`, `agent_runtime_state`, `agent_wakeup_requests`, heartbeat events, and watchdog decision tables.
- Plugins and routines: `plugins`, plugin config/state/entities/jobs/logs/webhooks, plugin database namespaces/migrations, plugin company settings, `routines`, `routine_revisions`, `routine_triggers`, and `routine_runs`.
- Access and operations: company memberships, instance roles, principal permission grants, invites, join requests, board API keys, CLI auth challenges, budget policies/incidents, feedback exports/votes, company skills, sidebar preferences, and company logos.

Decision-desk triage uses company-scoped sidecars rather than adding queue fields to every attention source:

- `decision_queues` stores durable named queues, optional retention overrides, server-derived creator/run provenance, and data-backed seed rules.
- `decision_queue_items` keys membership by `(queue_id, source_kind, source_id)` and repeats `company_id` for company-consistent joins.
- `decision_triage` keys current decide-by/snooze state by `(company_id, source_kind, source_id)` and preserves the latest setter attribution.
- `decision_triage_events` is the immutable mutation history for queue membership and triage overrides, including actor, run, API-key, and responsible-user provenance.
- `decision_retention` stores the attention source's last observed activity timestamp, monotonic version, Keep flag, and reversible archive provenance. Queue `retention_days` overrides use the shortest assigned queue threshold; otherwise the shelf threshold is 30 days.
- `decision_archive_notification_outbox` records one retry-safe origin-agent notification per source/archive version. The 90-day internal sweeper archives only unkept rows and coalesces delivery per origin agent.
- Queue membership never grants source visibility. Item writes re-authorize the referenced source, and queue reads re-authorize every member before returning rows or counts.

## 7.17 Personal primary agent (2026-10-07)

`user_company_preferences` has a unique company/user key, nullable `primary_agent_id`,
and sticky `primary_agent_initialized` flag. GET/PUT
`/api/companies/:companyId/primary-agent/me` derives the human identity from auth,
checks company access and agent visibility, rejects agent actors, and audits changes.
PUT accepts an approved, non-terminated agent; choosing a previously left agent
rejoins it under the existing membership rules. There is no explicit removal UI or
nullable PUT. Leaving, termination, and deletion clear the reference without
allowing a later creation to initialize it again. Pausing and errors retain it.

Initialization runs in the human-attributed creation transaction, including
onboarding, with uniqueness arbitrating concurrent creation. System provisioning
and agent-authored hires cannot initialize a human preference. Migration backfill
uses the earliest attributable human creation, preserving empty initialized state
when the original is gone, terminated, or left; unknown ownership stays unset.

The profile is the only setting surface. Replacing a primary requires the reviewed
avatar-to-avatar confirmation. A first choice has no modal. Only the profile and
roster show the accessible crown; the Agents sidebar pins the primary first without
duplication. Tasks preserve explicit/draft assignments, then choose a recent
eligible assignee, the eligible primary, or the existing fallback. Chat preserves
a valid recent conversation, then opens the primary, then retains its chooser.
Navigation alone does not create an execution. Failed preference mutations restore
the previous state and offer retry. Preferences and caches are company/user scoped.

## 8. State Machines

## 8.1 Agent Status

Allowed transitions:

- `idle -> running`
- `running -> idle`
- `running -> error`
- `error -> idle`
- `idle -> paused`
- `running -> paused` (requires cancel flow)
- `paused -> idle`
- `* -> terminated` (board only, irreversible)
- `* -> deleted` (board only, irreversible; tombstone, evidence rows kept)

## 8.2 Issue Status

Allowed transitions:

- `backlog -> todo | cancelled`
- `todo -> in_progress | blocked | cancelled`
- `in_progress -> in_review | blocked | done | cancelled`
- `in_review -> in_progress | done | cancelled`
- `blocked -> todo | in_progress | cancelled`
- terminal: `done`, `cancelled`

Side effects:

- entering `in_progress` sets `started_at` if null
- entering `done` sets `completed_at`
- entering `cancelled` sets `cancelled_at`

V1 non-terminal liveness rule:

- agent-owned `todo`, `in_progress`, `in_review`, and `blocked` issues must have a live execution path, an explicit waiting path, or an explicit recovery path
- `in_review` is healthy only when a typed execution participant, pending issue-thread interaction or approval, user owner, active run, queued wake, or explicit recovery action owns the next action
- A published advisory GitHub review can also remain `in_review` through an authorized external response wait or a saved monitor. Rating, CI state, and merge state alone do not create human attention. The current committed wait is an action path while its assigned endpoint and conversation remain active; it creates no Mine participation.
- a blocked chain is covered only when each unresolved leaf issue is live or explicitly waiting
- external waits are durable only when persisted as a bounded monitor/scheduled wake, a first-class blocker with a named owner and action, or healthy delegated child work connected by a blocker edge when the source must wait; parent/child structure alone is not a wait path
- automatic monitor checks require an agent-owned task in `in_progress` or `in_review`; an authorized human may request one check of a retained monitor on a `blocked` task through normal admission without changing its status or bypassing dependency, recovery, ownership, pause or budget gates; provider-quota recovery monitors remain paused until the task resumes; a skipped manual dispatch returns a conflict instead of claiming success
- unmanaged shell jobs, detached sessions, adapter child processes, local polling loops, PIDs, logs, and comments are evidence rather than liveness; a managed runtime service counts only when paired with a persisted monitor, wake, blocker, or delegated issue that owns the next check
- heartbeat finalization evaluates liveness from persisted Paperclip state; an issue cannot remain healthy `in_progress` solely because the exiting heartbeat started a local/background watcher
- a continuation cancelled as `issue_continuation_waiting_on_review` first converts a current typed wait target into a first-class wait; without a current target it is classified as `deliberate_wait_without_target` and gives the invokable original owner five normal-model disposition-repair attempts (immediate, then after 60, 120, 240, and 480 seconds, with up to 10 percent jitter)
- disposition repair revalidates blockers, children, interactions, approvals, monitors, execution stages, queued wakes, active runs, work products, owner invokability, budgets, and governance before every attempt; the attempt bound is keyed by durable source state, so comments or equivalent parked prose do not reset it while durable source-state changes may establish a new fingerprint
- exhausted disposition repair appears in both task threads as “Agent needs attention,” with recorded attempt details and an explicit retry action; display uses structured recovery evidence, and the server rechecks the exact action, current task state, original owner, pause/approval/dependency/budget gates before restoring the task to todo
- backwards-compatible upgrades count consecutive historical `issue_continuation_waiting_on_review` cancellations for the unchanged accepted-interaction source state against the same five-attempt disposition-repair ceiling; missing pre-upgrade recovery-action rows do not reset the budget
- the source fingerprint, source-attempt count, next due time, source owner, and return owner persist in the recovery action; startup and periodic reconciliation resume that exact lineage without duplicate wakes, fold it when a current typed wait appears, and reschedule or escalate an expired action that has no live scheduled run
- source-attempt exhaustion opens one board-owned source-scoped recovery action without changing the source assignee and without waking a substitute agent; the board explicitly chooses whether to repair, retry the original owner, reassign, or resolve
- an active recovery action counts as a live source or blocker-chain path only while its owner has a live run, queued wake, scheduled retry, typed wait, or explicit board escalation; source and blocker projections consume the same nested recovery-path result
- a board-accepted recovery carrier park is a separate lawful nonterminal stop: an exact source/action/decision binding plus a manual pause hold; it preserves source escalation and real blocker facts, stops exact-action automation, and requires explicit board release without source repair or wake (see `doc/execution-semantics.md`)
- when Paperclip cannot safely infer the next action, it surfaces the problem through visible blocked/recovery work instead of silently completing or reassigning work
- explicit recovery actions are the liveness primitive; source-scoped actions are the default form, issue-backed recovery is a fallback for independent repair work or safety boundaries, and comments alone are evidence rather than a healthy liveness path
- recovery-action ownership is separate from source-task ownership: automatic repair and board escalation preserve both source assignee fields; reassignment requires an explicit board decision or a policy-defined serious failure
- source-scoped recovery routing is cause-keyed: bounded continuity and disposition repair may retry only the original agent; provider-quota failures create/reuse a scheduled wait-recovery monitor; every other exhausted or unsafe path creates/reuses a board-owned recovery action with `routingPolicy: board_escalation_no_takeover_v1` and no substitute-agent wake
- legacy active agent-owned recovery actions remain readable, resolvable, and API-compatible after upgrade, but reconciliation does not enqueue another takeover wake for them
- active-run output silence is an informational board UI signal at five minutes (`suspicious`) and fifteen minutes (`critical`); it does not create or update issues or recovery actions, comment on or block source work, change assignments, or wake an agent
- board snooze and continue decisions suppress the run signal until their stored re-arm time; a false-positive decision suppresses it permanently for that run; open legacy evaluation issues remain readable and manually resolvable without automatic refresh

Detailed ownership, execution, blocker, active-run watchdog, crash-recovery, and non-terminal liveness semantics are documented in `doc/execution-semantics.md`.

For native ordinary tasks, answering a Board comment does not authorize an
indefinite response wait when the structured result reports blocking remaining
work. Without a recorded wait condition, reject the finish report or use the
bounded incomplete-work recovery path. Preserve real governance and pause gates,
conversation lifecycles, and protection against replaying superseded requests.

## 8.3 Approval Status

- `pending -> approved | rejected | cancelled`
- terminal after decision

## 9. Auth and Permissions

## 9.1 Board Auth

- Session-based auth for human operator
- Board has full read/write across all companies in deployment
- Every board mutation writes to `activity_log`

Human invitations default to the Operator role. Its default grants allow agent
creation and configuration, skill editing, environment management, invitations,
task assignment, connection and tool management/use, and tool
and agent-action audit views. Operators do not receive `joins:approve` or
`users:manage_permissions`. Explicit invitation grants remain authoritative.
Creating a human invitation also requires any of these two membership powers
included in its selected role. Operators can invite Operators and Viewers;
inviting an Admin requires join approval, and inviting an Owner also requires
member-permission management.
This preset change adds no database migration; existing role-default seeding
continues to insert missing grants without replacing custom scopes.

## 9.2 Agent Auth

- Bearer API key mapped to one agent and company
- Agent key scope:
  - read org/task/company context for own company
  - read company-visible tasks and comments
  - comment on and update visible tasks under the shared write rule
  - create child tasks and assign visible work for delegation under the same rule
  - report heartbeat status
  - report cost events
- Agent cannot:
  - bypass approval gates
  - modify company-wide budgets directly
  - mutate auth/keys

## 9.3 Permission Matrix (V1)

| Action | Board | Agent |
|---|---|---|
| Create company | yes | no |
| Hire/create agent | yes (direct) | new standard agents: direct via `canCreateAgents`; low-trust policy or approval gates can restrict |
| Pause/resume agent | yes | pause: no; resume: direct `agents:configure` grant only |
| Create/update task | yes | yes |
| Force reassign task | yes | limited |
| Approve strategy/hire requests | yes | no |
| Report cost | yes | yes |
| Set company budget | yes | no |
| Set subordinate budget | yes | yes (manager subtree only) |
| Manage responsible user's inbox state | yes | yes (default-open policy) |
| Manage another user's inbox state | yes | saved target-user opt-in or scoped `inbox:manage` grant |
| Set work-object visibility (issue/project) | no | no (pro gate) |

Agent resume is the only grant-gated exception in the lifecycle-route group. An
agent actor calling `POST /agents/:agentId/resume` must pass the protected
`agent_config:update` decision with `scope.requiresChangeGrant: true`; self
access does not bypass that decision, and `agents:suggest-changes` alone cannot
apply the lifecycle change. Pause, clear-error, terminate, approval, and
key-management routes remain board-only.

An ordinary standard agent receives a direct `agents:configure` grant on
creation. Existing agents keep their current permissions; no backfill runs.
Low-trust and managed built-in agents do not receive this default. See
[agent permission defaults](agent-permission-defaults.md) for the full inventory.
Agent-authenticated changes cannot set or restore host-executed process adapter
configuration, including commands and environment values. Agent-authenticated
rollbacks cannot restore host-executed workspace commands either.

### 9.3.1 Shared default-open issue writes

> **Fork divergence.** This deployment does not adopt the default-open ALLOW.
> `ALLOW_DEFAULT_OPEN_VISIBLE_ISSUE_WRITE` in `server/src/services/authorization.ts`
> is `false`, so visibility is necessary but not sufficient for `issue:comment`
> and `issue:mutate`: a standard-trust agent still needs a grant of its own —
> assignee, creator, org-chain ancestor, or explicit mention. Everything else
> below holds as written, including the visibility precondition, the
> excluded key scopes, the run-lifecycle controls, and the cross-issue cap.
> `tasks:assign` is unaffected: there the shared rule replaced an unconditional
> allow, so it only narrows.

For standard-trust agents, issue comments, issue field/status updates, child
creation under a parent, and assignment share one authorization rule: the
target issue must be visible to the agent and the responsible user represented
by the run must also be authorized. In V1, issue visibility defaults to the
whole company, so these writes are company-wide by default.

The shared rule does not widen low-trust, `skill_test`, or `task_bridge` key
scopes. It also does not replace run-lifecycle controls: checkout ownership,
active-run conflicts, status-transition validation, interaction ownership,
budget gates, and pause gates remain independently enforced. Comment access is
structurally downstream of issue read access (`issue:comment` is a subset of
`issue:read`).

Low-trust agents may create self-assigned tasks and subtasks inside their existing
project or root-task scope. Both creation endpoints enforce task-assignment
authorization, including responsible-user and protected-assignment checks, even
when the new task is unassigned. Created tasks retain the effective containment
policy and quarantined source attribution. Self-assigned decomposition does not
count as delegation back to another agent. Persistent instruction changes remain
restricted except for self-edits requested through authenticated owner chat.
That exception requires the current accepted identity and a recorded direct
board-message wake, and rechecks the user's current instruction-editing permission
when saving. It does not extend to outside work, subtasks, peer instructions, or
other privileged configuration. Denials name the specific restriction.

Authenticated board direction permits a low-trust agent to execute its own
human conversation or the exact task explicitly assigned or addressed by a human.
This server-owned exception is bound to the current assignee and the run's task;
it uses existing conversation identity and authenticated execution-request records,
including same-task retry ancestry. It does not expand inherited boundaries or
grant privileged tools. Backlog assignments retain the existing human requester
without starting a run. Reassignment transactionally cancels prior human requests,
including service/plugin writes; cancelled runs cannot authorize later retries. See `doc/LOW-TRUST-PRESETS.md` for containment details.

Project or repository access is a separate boundary from exact-task direction.
A workspace project denial appears on the task with a link to the agent's
Permissions / Trust settings. Board operators with `agents:create` can add
same-company projects through `POST /api/agents/:id/project-access`; the operation
locks the agent, preserves existing permissions and audits added projects.
Saving does not retry work. The task offers explicit Retry after the required
projects are allowed, and dispatch rechecks authorization. Readiness checks the
task's current organizational project and selected workspace source, including
a valid pending selection. Moving the task to an allowed project does not clear
a retained source's access requirement. Existing setup failures with the exact
project-boundary denial also receive the explanation on reload, without assuming
that the task's current project caused the historical failure. A stale or
unavailable workspace selection stays in the non-retryable failure state; it
does not ask the user to grant project access that cannot repair the selection.

Cross-issue writes are contained per heartbeat run. An agent-authored comment
may wake the target assignee, including an explicit `resume: true` comment on a
`done` or `cancelled` issue, but the wake remains agent-class and is subject to
the normal agent rewake throttle; comment presentation cannot give it human
wake privileges. Agent issue comments and updates require a persisted heartbeat
run bound to the authenticated agent and company; missing, invalid, or mismatched
run context fails closed before mutation. A run may attempt at most 20 cross-issue comments, issue
updates, or issue-thread interaction resolutions across one shared counter. The
server records each attempt with its source issue, target issue, run, count, and
rollout mode, and fails closed with the cap in the error once enforcement is
active. Writes to the run's own source issue are not counted. Assignee self-comments do not
wake the assignee, and a non-assignee comment cannot mint a mention grant.

Agent @-mentions are context links only: they do not wake the mentioned agent,
assign work, or forward comments to another task. Normal comment feedback still
routes to the current assignee. Work for another agent requires explicit
assignment, delegation, or a review request.

Agent-authored issue comments persist the responsible user derived from the
authenticated actor; clients cannot choose that attribution. Each comment also
records the write-policy reason, and spoof attempts fail with an audited 422.
Every issue PATCH emits an `issue.updated` activity receipt containing the
actor, responsible user, run, authorization reason, and field-level before/after
changes so both agent and board edits are visible in the issue activity stream.

## 9.4 Permission Terminology and Default Visibility Rule

Paperclip keeps company-scoped visibility as the default. The task-ACL foundation adds opt-in private issues while preserving `open` for all existing and unspecified issues.

The approved term set is:

- **Agent profile visibility**: identity-level facts needed for delegation and governance (name, role, capabilities, reporting lines).
- **Agent config visibility**: adapter/runtime config metadata and secret-access policy.
- **Assignment/invocation permission**: who may modify or execute a task.
- **Work-object visibility**: who can read/write issues, comments, projects, and attachments.
- **Tool/secret policy**: what tools and secret-backed credentials an agent can use and what appears in logs.
- **Escalation authority**: where refusal/blocked decisions route (manager, then board).

## 9.5 Core V1 Rule: what “private” means

- A **private marker** on an agent profile (where represented) does **not** make company-visible work private.
- Work objects remain company-open by default. An issue or project can opt into the shared private-read predicate.
- Organization-wide custom ACL policy remains deferred to Pro/Enterprise controls.

## 9.6 V1 vs Pro/Enterprise Controls (recommended target split)

| Permission area | Free / V1 default | Pro / Enterprise |
|---|---|---|
| Company boundary | Hard boundary only (`company_id`) | Multi-company policy overlays (`membership`, `project`, and `task` scopes) |
| Simple roles | Board + agent roles with existing approval/budget gates | Additional role aliases + scoped approver roles |
| Profile visibility | Full profile visibility for coordination and audit | Optional profile redaction / selective sharing for external surfaces |
| Config visibility | Board full read with redacted secret fields; agent config read/write constrained by own agent identity | Scoped config visibility controls and central policy enforcement |
| Assignment/invocation | Assignment creates execution authority; board can reassign or force release | Delegation policies and scoped invokers with deny-listed tool classes |
| Work-object visibility | Company-open by default; opt-in private issues/projects with explicit user or agent access | Policy-driven ACLs and reviewer-only channels |
| Tool/secret policy | Secret refs, log redaction, and adapter-level command/webhook restrictions | Tool allowlists with centralized policy evaluation |
| Company skills | Open to authenticated company agents; core enforces invariants and any stored restriction policy | Paperclip EE policy editor, protected-skill controls, presets, simulation, and policy audit UX |
| Inbox management | Responsible agent may archive/unarchive its responsible user's Mine items under a default-open user policy; explicit cross-user access requires saved target-user opt-in or `inbox:manage`; all mutations are audited | Policy administration UX, organization presets, simulations, bulk controls, and richer audit/reporting surfaces |
| Escalation | Escalate from agent to manager to board; board approval/budget gates remain authoritative | Escalation routing and SLA windows |

## 9.7 Recommended first-slice implementation order

1. Lock route-level checks for existing company boundaries, actor extraction, and approval/budget gates.
2. Treat profile privacy as external-facing signal only; do not use it to hide company-visible work objects.
3. Enforce assignment/invocation coupling (`assignee`/`agent` checks, checkout semantics, invocation checks).
4. Standardize read-path redaction for secrets and secret references, including logs and activity.
5. Standardize escalation paths (`blocked` and refusal) so non-board agents hand off by manager/board with immutable audit.

## 9.8 Scoped Task Assignment Grants

`tasks:assign` remains the broad assignment permission. Existing unscoped grants preserve compatibility and allow the principal to assign any visible company task within normal company-boundary checks.

`tasks:assign_scope` is the constrained assignment permission. Its `principal_permission_grants.scope` JSON must include at least one recognized constraint:

- Project scope: `projectId`, `projectIds`, or `allow: ["project:<projectId>"]`.
- Target-agent allowlist: `agentId`, `agentIds`, `assigneeAgentId`, `assigneeAgentIds`, `targetAgentId`, `targetAgentIds`, or `allow: ["agent:<agentId>"]`.
- Managed-subtree scope: `managerAgentId`, `managerAgentIds`, `managedSubtreeAgentId`, `managedSubtreeAgentIds`, `subtreeAgentId`, `subtreeAgentIds`, `subtreeRootAgentId`, `subtreeRootAgentIds`, or `allow: ["subtree:<agentId>"]`.

When multiple constraint families are present, assignment must satisfy all of them. Denials return `403` with a generic scope explanation and do not disclose details about hidden or unrelated resources.

A protected-agent hard block is represented canonically as
`authorizationPolicy.protectedAgent.blockAssignment: true`. It denies assignment
even when the caller has a broad or scoped assignment grant. A company
administrator must remove the block before assignment can be retried; no pending
approval is created. The legacy fields `protectedAgent.requiresApproval` and
`assignmentPolicy.protectedAgentRequiresApproval` remain fail-closed compatibility
aliases for the same hard block, but API denial copy must describe the block and
administrator remediation rather than promising a nonexistent approval step.

### 9.8.1 Issue-thread interaction resolver contract

Issue-thread interactions are coordination records, not grants of authority. Every
interaction kind defaults to resolver policy `anyone` when the create request omits
`resolverPolicy`. Restrictions are opt-in, but confirmations, checkbox
confirmations, and item verdicts must name a reachable user or agent even under
`anyone`; `human_only` requires a reachable user.

Question, confirmation, checkbox confirmation, and item verdict cards stay pending
when a user sends an ordinary task comment. Their `supersedeOnUserComment` flag
defaults to `false`. A creator may set it to `true` when a comment should replace
the pending request, as the opening onboarding question does.

Canonical resolver policies are:

- `anyone`: any authenticated actor in the interaction's company who can read the
  issue and use the normal resolution route. For agents this includes the creator
  agent and the creating/source run.
- `not_creator`: the explicit independent-review policy. It excludes the creator
  agent and creating/source run while otherwise using the ordinary agent resolver
  path.
- `human_only`: only an authorized human/board actor may resolve the interaction.

`board_or_agents` and `board_only` are deprecated migration and API-input aliases.
For new writes they normalize to `anyone` and `human_only`, respectively. API reads
return canonical requested/effective policies, compatibility aliases, and immutable
provenance. The persisted provenance is `explicit`, `inherited`, or
`legacy_inherited_restriction`; the effective-policy source is `requested`,
`company_cap`, or `governed_action`.

Historical rows predate explicit-vs-inherited provenance. Migration must never
silently widen an ambiguous pending card: legacy `board_or_agents` rows retain the
old creator-excluding behavior as canonical `not_creator`, legacy `board_only` rows
become `human_only`, and both are marked `legacy_inherited_restriction`. Resolved
outcomes and resolver attribution are immutable.

An explicit named agent or user addressee and a company-configured cap may narrow
the effective audience. Only the exact named addressee may resolve an addressed
interaction; a human does not override a user addressee. Explicit user recipients
must exist and be authorized to respond in the issue's company before creation.
Ordinary Agent Chat questions derive their user recipient from the persisted
conversation owner. A conflicting explicit user recipient is rejected; IDs are
never guessed or repaired. Ordinary task questions keep optional addressing. A
new unaddressable confirmation is refused with `422 interaction_unaddressable`,
records a refusal activity, and does not leave a pending interaction.
A cap never widens the requested audience. Tool-action confirmations and
other hard-governed action cards remain `human_only` (or move to the formal approval
system) regardless of a requested open audience.

Surfaces that offer a resolution must state the effective audience before the
operator acts, from server metadata rather than a client-side policy inference.
Issue-thread cards read it from the interaction snapshot; attention rows read it
from the feed item's `resolverAudience` (canonical requested/effective policy,
effective-policy source, provenance, and the addressee/creator identities the
evaluator compares against), because a collapsed row carries decision verbs
before the interaction itself is fetched. A failed resolution keeps the server's
denial reason in visible, assertively announced feedback and names who may
respond; an audience denial is permanent, so it must not degrade to a retry
prompt. Neither surface may enable or disable a control on its own authority.

Every resolution remains company-scoped, run-attributed for agent actors,
low-trust/task-bridge contained, target-current, and exact-once. Target staleness,
supersession, continuation idempotency, and activity attribution remain mandatory.
An open audience is not an uncapped one: when an agent run resolves an interaction
on an issue other than its own source issue, the resolution is a cross-issue
mutation and consumes the per-run cross-issue influence budget in §9.3, charged
after audience authorization and before the interaction mutation, child tasks,
continuation, tool action, or wake. Same-issue resolutions and board/user
resolutions are outside that counter.
Accepting or answering an interaction records a response only: suggested-task
creation, provider/tool calls, deployment, spend, hiring, secrets, execution-policy
decisions, and every other downstream effect must re-run its own authorization and
approval checks. Mislabeling a governed action as an open interaction grants no
downstream capability.

## 9.9 Task Watchdog Authority Contract

A task watchdog is a scoped execution capacity for a configured watchdog agent on one watched issue subtree. It is not a separate principal, does not inherit board auth, and does not expand the selected agent's company boundary. The server must enforce the watchdog contract from persisted watchdog configuration and run context; custom instructions and prompt text can narrow the mandate but cannot expand it.

The watched subtree is the source issue plus descendants reached through `parent_id`, excluding every issue whose `origin_kind = 'task_watchdog'` and excluding all descendants below those watchdog issues. The generated reusable watchdog issue is outside the watched work subtree for scan purposes, but the watchdog agent may update that reusable watchdog issue to record its own review disposition.

Task-watchdog wakes must include server-derived capability metadata that names the watched root, reusable watchdog issue, excluded `task_watchdog` origin branches, allowed operations, and denied operations. Watchdogs must use that metadata and server denials for capability discovery; they must not create visible probe issues, comments, or throwaway tasks to learn their permissions.

### Allowed watchdog mutations

Within the watched subtree, a watchdog run may perform only mutations that restore or clarify the next live/waiting path:

- add comments that explain findings, evidence, and next action
- create descendant follow-up issues under an included subtree issue, inheriting company, project, goal, and workspace context from that subtree
- assign or reassign included issues to active, invokable, same-company agents when normal assignment checks and scoped assignment grants allow it
- move included issues among `todo`, `in_progress`, `in_review`, and `blocked` when the transition is needed to restore a valid action path
- reopen `done` or `cancelled` included issues only with explicit resume metadata and an audit comment when evidence shows the stopped disposition is wrong or incomplete
- add, replace, or clear blockers on included issues when the blocker target is in the same company and the change makes the waiting path more accurate
- set or refresh a one-shot monitor on an included issue when the current assignee owns the future check
- resolve issue-thread interactions through the ordinary resolver-audience path
  when the watchdog agent otherwise has issue access and the effective policy allows it
- update the reusable watchdog issue itself to `done`, `in_review`, or `blocked` with the evidence for the watchdog decision

Every watchdog-triggered mutation must write activity with the watchdog id, source issue id, watchdog issue id when present, run id, and stop fingerprint. Mutations still use the normal status-transition, blocker, assignment, budget, and company-boundary guards.

### Atomic recovery batch

A watchdog run may submit an atomic recovery batch of at most 3 mutations drawn from the allowed-mutation list above, validated against the stop fingerprint that run observed. The server applies the batch all-or-nothing: if the subtree's stop fingerprint changed between observation and application — the subtree went live concurrently — the entire remainder of the batch is aborted and the staleness is recorded as evidence on the reusable watchdog issue. The batch is single-shot per watchdog run. This replaces the exactly-one-fresh-write model: the stale-guard's purpose (never mutate a subtree that concurrently went live) is preserved by fingerprint validation on the whole batch rather than by capping the run at one write, so a restoration that needs both a state-restoring `PATCH` and an explanatory comment cannot forfeit the restoration by ordering the comment first.

### Restoration verification and escalation

Reviewed-fingerprint suppression is disposition-aware. A watchdog disposition of "stopped state is legitimate" suppresses re-fire for that fingerprint as today. A disposition of "live path restored" arms a bounded verification instead:

- if a later scan observes the subtree stopped with a fingerprint equal to the one the restoration claimed to fix, the watchdog re-fires with an incremented attempt count for that fingerprint lineage
- restoration-attempt lineage (attempt number, claimed-fixed fingerprint, restoration actions) is persisted durable watchdog state
- the stop fingerprint (or the lineage check) must account for intermediate-node durable updates so a restoration that changes no stopped leaf is classified as a failed restoration, not as a reviewed stop
- after N attempts (N = 2–3, configuration-bounded) on the same fingerprint lineage, the platform stops re-firing and escalates to a human — the watchdog owner or a board notification — with the attempt history attached

Escalation is terminal for the automatic loop: no further watchdog wakes fire for that lineage until a human or a new durable subtree change produces a different fingerprint.

### Disallowed watchdog mutations

A task watchdog must not:

- mutate issues outside the watched subtree, except for comments or newly created follow-up issues that are children of included subtree issues
- mutate company, project, goal, agent, auth, API key, budget, secret, environment, plugin, or deployment settings
- approve or reject rows in the `approvals` table, including hiring, CEO strategy, spend, budget override, or `request_board_approval` decisions
- resolve execution-policy decisions unless the watchdog agent is the typed participant under that policy outside of its watchdog capacity
- force-release checkout/execution locks, cancel active runs, terminate processes, or perform active-run output watchdog decisions
- create visible probe issues, comments, or throwaway tasks to discover whether an operation is allowed
- delete issue documents, comments, attachments, work products, or activity records
- change the watchdog configuration, select a different watchdog agent, or create nested watchdog configurations
- treat custom instructions as authority to bypass approval gates, cross company boundaries, access secrets, or override this contract

When the safe next action needs one of these disallowed mutations, the watchdog must leave a valid waiting path by commenting, creating an in-subtree escalation/follow-up issue, assigning to the correct owner, or leaving the source issue blocked on a first-class blocker.

### Interaction resolution

A task-watchdog run has no special resolver audience, plan-purpose marker, or
interaction-kind allowlist. The task-watchdog context neither widens nor
categorically removes the selected agent's ordinary interaction authority. The
same evaluator used for every agent applies `anyone`, `not_creator`, `human_only`,
named-addressee, company-cap, company-boundary, run-attribution, low-trust,
task-bridge, target-staleness, and exact-once checks.

Resolving an interaction does not authorize its downstream effect. In particular,
an accepted plan still passes normal decomposition/idempotency checks, and a
governed action still requires its own typed reviewer, permission, or formal
approval. A watchdog may not use an open coordination response to bypass any item
in the disallowed-mutations list above.

### Downstream acceptance criteria

Implementation, security, UI, and QA work for task watchdogs must prove these contract points:

- server tests deny cross-company watched issues, watchdog agents, watchdog issues, blockers, interactions, and assignment targets
- server tests deny paused, terminated, pending-approval, budget-blocked, or otherwise uninvokable watchdog agents
- watchdog-scoped mutations can touch only the watched subtree and the reusable watchdog issue, with activity records for each mutation
- interaction tests prove watchdog runs use the same resolver policy as ordinary agents, without a watchdog-only kind or purpose-marker exception
- interaction tests cover `anyone`, `not_creator`, `human_only`, named addressees, company caps, stale targets, governed actions, newer user comments, low-trust/task-bridge containment, and cross-company denial
- scheduler tests prove live runs, queued wakes, and scheduled retries suppress watchdog wakeups, while terminal, cancelled, blocked, and review leaves are still verified when the subtree has no live path
- tests prove `task_watchdog` origin issues and descendants are excluded from scans so watchdogs do not trigger themselves
- recovery-batch tests prove batches are capped at 3 allowed mutations, applied all-or-nothing, and aborted with recorded evidence when the observed stop fingerprint went stale mid-batch
- restoration-verification tests prove a "live path restored" disposition re-fires on an unchanged fingerprint with an incremented attempt count, a failed intermediate-node restoration is not treated as a reviewed stop, and the N-attempt bound escalates to a human with attempt history instead of firing forever
- regression tests prove watchdog capability discovery comes from wake metadata/denials and denied probes do not create visible issues
- UI copy and badges distinguish task watchdogs from active-run output watchdogs, monitors, reviewers, approvers, and liveness recovery
- prompt/context tests prove custom instructions are appended after non-overridable safety constraints and cannot expand authority
- QA validates a full create/edit/remove/run/reuse flow with screenshots for UI changes

No unresolved policy decision blocks implementation once CTO and Security accept this contract. Deliberately deferred and disallowed for the first implementation: letting watchdogs cancel active runs, approving board/governance actions, mutating outside the watched subtree, or allowing watchdog agents to modify their own watchdog configuration. Any expansion of those capabilities requires a new product/security review.

## 9.10 Company Skill Policy Contract

### Product default

An authenticated agent may perform normal company-skill work without a skill-specific grant when the target company has no explicit skill policy. This includes creating, importing, installing, editing, updating, testing, resetting, and removing skills. Core MUST NOT introduce a `skills:author` prerequisite, a draft-only default, or an activation-approval default.

Authorization order is fixed:

1. Enforce non-configurable platform invariants.
2. Evaluate the company's explicit skill policy when one exists.
3. Otherwise allow the authenticated company agent.

Non-configurable invariants include authenticated actor identity, exact company scoping, source and workspace path containment, package and frontmatter validation, secret redaction/non-export, immutable audit attribution, and any hard runtime isolation rule. A policy rule, legacy grant, plugin, or EE configuration cannot override these invariants.

For avoidance of doubt:

- Local-path imports, updates, resets, and project scans MUST resolve under a Paperclip-known local workspace root or a Paperclip-managed skill root. Arbitrary host filesystem paths are invalid even when the caller is otherwise authorized. Caller-supplied `source`, `sourceLocator`, or similar path strings are descriptive input only; they MUST NOT expand authority beyond those approved roots.
- Remote imports and updates MUST normalize to a known source category, require validated HTTPS or catalog sources, and resolve immutable content before install (for example pinned Git commit/content hash or pinned package version). Unknown schemes, unknown source categories, symlink escapes, and out-of-tree files fail closed before persistence.
- Unsafe executable content, fetch-and-exec patterns, and secret exfiltration or non-redacted secret material are platform safety failures. Policy cannot waive them; the route MUST reject the operation before any new skill version, install, update, or reset is persisted.
- Mandatory activity attribution is part of the invariant boundary. If the required audit record for a skill mutation or policy mutation cannot be persisted, the mutation MUST fail or roll back; do not return success with missing auditability.

### Canonical actions and resources

The version 1 evaluator uses these stable action identifiers:

- `skills.create`: create or fork a company-authored skill and create skill versions
- `skills.import`: import or scan skills from a workspace, Git source, URL, or package
- `skills.install`: install a catalog or externally sourced skill into the company
- `skills.edit`: change skill metadata, name, files, test inputs, or test templates
- `skills.update`: install a newer upstream revision
- `skills.test`: start, cancel, or remove a skill test run and run a skill audit
- `skills.reset`: restore the installed/upstream revision
- `skills.remove`: delete a company skill

Policy resources may include `skillId`, stable `skillKey`, `sourceType`, and `sourceLocator`. The stable source categories are `workspace`, `catalog`, `git`, `external_package`, `generated`, and `unknown`; adapters may preserve a more specific source value as metadata, but policy evaluation MUST normalize it to one of these categories. Core derives actor and company identity from authentication and derives known resource fields from stored data; a mutation client cannot authorize itself by supplying actor or resource identity fields.

### Version 1 policy document

Absence of a policy record is semantically equivalent to the following document, but core SHOULD avoid materializing records for untouched companies:

```json
{
  "schemaVersion": 1,
  "revision": 0,
  "defaultEffect": "allow",
  "rules": []
}
```

An explicit policy has a monotonically increasing `revision`, a `defaultEffect` of `allow` or `deny`, and ordered rules. Each rule contains a stable `id`, integer `priority`, `effect` (`allow` or `deny`), a subject selector (`all_agents`, agent ids, or role names), one or more canonical actions, and optional resource selectors for skill ids/keys and normalized source types/locators. An omitted resource selector matches every resource for the listed action.

Rules are evaluated by ascending `priority`, then stable rule id; the first matching rule decides. If no rule matches, `defaultEffect` decides. This supports both the normal open policy with targeted deny rules and an opt-in restricted preset with default deny plus explicit allow rules. Core MUST validate policy documents atomically and reject ambiguous, unknown-version, unknown-action, cross-company, or malformed selectors with `422`.

Every decision returned by the evaluator has this stable shape:

```json
{
  "allowed": false,
  "action": "skills.install",
  "reason": "explicit_rule",
  "policyRevision": 7,
  "matchedRuleId": "deny-external-packages",
  "remediation": "Contact a company administrator to change the skill policy."
}
```

`reason` is one of `platform_invariant`, `no_policy_default`, `explicit_rule`, `policy_default`, or `legacy_compatibility`. Mutation routes MUST use this evaluator and return `403` with code `skill_policy_denied` and the non-sensitive decision fields when an explicit restriction denies an operation. Denials must identify the action and remediation without exposing hidden rule data, secrets, or another company's policy.

Platform-invariant failures are not policy denials and MUST use stable machine-readable error codes so clients can distinguish non-overridable safety failures from optional administrative restrictions. Version 1 requires a finite code set covering at least:

- `skill_authentication_required`
- `skill_company_boundary_denied`
- `skill_workspace_boundary_denied`
- `skill_source_validation_failed`
- `skill_unsafe_content_blocked`
- `skill_secret_handling_blocked`
- `skill_policy_admin_required`

Core Skill Studio and Paperclip EE MUST treat those codes as hard platform failures, not as prompts to loosen policy.

### Core API and ownership boundary

Core owns and ships these company-scoped endpoints:

- `GET /companies/:companyId/skill-policy` returns the effective versioned policy, its revision, and whether it is materialized or the open default.
- `PUT /companies/:companyId/skill-policy` atomically replaces the policy and requires the caller's expected revision; stale writes return `409`.
- `DELETE /companies/:companyId/skill-policy` removes explicit configuration and restores the open default.
- `POST /companies/:companyId/skill-policy/evaluate` simulates decisions for administrative tooling without performing a skill mutation.

Policy reads, writes, deletion, and simulation enforce company access. Policy mutation and cross-principal simulation require board administration authority or the existing `users:manage_permissions` capability; ordinary skill access does not. Every policy mutation writes an activity event containing the actor, previous revision, new revision, and a redacted change summary. Skill mutation activity logging remains required independently of the policy decision.

Paperclip EE owns the detailed editor, presets, protected-skill management, policy simulation UX, and policy-specific audit views. EE consumes the core endpoints and does not implement a second evaluator. Core may expose a concise effective-policy summary and denial state, but MUST NOT depend on EE for enforcement or make EE installation a prerequisite for normal skill work.

### Compatibility and availability

- Existing companies with no explicit restriction adopt the open default, including companies that previously depended on missing grants to deny skill changes. Release notes and upgrade guidance MUST call out this behavior change.
- Existing explicit restriction policies remain effective after migration.
- Legacy `skills:create` and `skills:suggest-changes` positive grants remain accepted in APIs and portability packages. Historically either positive grant authorized the broad company-skill mutation surface, so in an explicit restricted policy either grant remains a compatibility allow fallback for all eight canonical skill actions only when no explicit rule matched. They never override an explicit deny or a platform invariant. With no explicit policy they are redundant because the default already allows the action.
- Legacy `skills:suggest-changes` consent state is not a platform invariant for company skills and does not add a second mutation gate under the open-default policy. Companies that require approval or consent before skill changes must express that restriction through explicit skill-policy rules; authentication, company boundaries, source containment, validation, auditability, and runtime safety remain non-configurable invariants.
- Import preview MUST report whether a package contains an explicit skill policy or legacy grants and how each will map. Import apply MUST preserve explicit policies, normalize supported legacy grants, and reject unknown policy versions rather than silently weakening them.
- Export MUST include explicit skill policy configuration and retained legacy grants in `.paperclip.yaml`, never secret values or environment-specific paths. An unconfigured company exports no synthetic restriction.
- If Paperclip EE is unavailable or removed, core continues to enforce stored policies and expose the policy API. Normal skill work remains available under the open default; explicit denials use core remediation text rather than a broken EE-only link.

### Required regression tests

Phase 2 server tests and Phase 4 UI tests must prove:

- unauthenticated actors and authenticated actors from another company are denied for all skill mutation routes and all skill-policy routes
- local-path imports and project scans reject paths outside approved workspace or managed-skill roots, including symlink escapes and out-of-tree files
- remote imports and updates reject unknown schemes/categories, unpinned mutable refs, unsafe executable content, and secret exfiltration patterns before persistence
- policy mutation, policy reset, and cross-principal policy simulation require board administration authority or `users:manage_permissions`; ordinary open-default skill access never grants those actions
- explicit policy denials return `skill_policy_denied`, while platform safety failures return the stable invariant denial codes above
- successful skill mutations and policy mutations persist activity records with actor, company, run attribution, normalized action, and revision/change summary; audit-write failures do not leave successful unaudited mutations behind

## 9.11 Inbox Management Permission and Ownership Contract

`inbox:manage` is the permission key for agent-driven per-user inbox archive state. Inbox archive state changes presentation in a user's Mine inbox; it does not change issue status, assignment, visibility, or the underlying work record.

Core authorization follows these rules:

- Board users may archive or unarchive inbox entries for users in the company.
- An agent may manage the responsible user's inbox without an explicit grant when the authenticated run resolves that user and the user's inbox-agent policy permits the agent. This is the default-open path.
- A user may set inbox-agent policy to `disabled` or `allowlist`. Policy restrictions override the default-open path, and low-trust agents are denied.
- An agent targeting any user other than its resolved responsible user requires either a materialized target-user policy that permits that agent (`open` or matching `allowlist`) or an explicit `inbox:manage` grant. The implicit default-open policy for a missing row remains responsible-user-only, so it never becomes a blanket cross-user grant. Grants may be unscoped or constrained by `scope.userIds` and act as administrative overrides, including over a disabled target-user policy.
- Archive and unarchive operations are company-scoped, reversible, and activity logged with actor, agent, run, target user, target-resolution source, and policy mode.
- Concurrent archives keep the newest archive time and its actor attribution. An earlier request must not undo an archive written by human completion while it waited. Unarchive removes that state so a later archive starts fresh.
- New qualifying issue activity may invalidate an archive so the item resurfaces; archival is not a substitute for resolving or closing work.
- Viewing an issue may update its per-user read receipt, but read receipts alone do not enroll the issue in Mine. Mine participation begins with direct human creation of an ordinary task, human assignment, a direct board/API comment, or another deliberate audited user mutation. Open requests addressed to the person also admit the task until resolution. Channel and routine creator attribution, imported comments, and manual routine runs do not establish participation.

Failed-run rows in Mine and the inbox badge use the run's `responsibleUserId`.
Another user's run does not appear there, even for a shared agent. Select the
latest run per agent before checking ownership so older failures do not resurface.
Unattributed runs appear only for `local-board` in Mine; an unresolved viewer
identity shows no failed runs. All retains company-wide failed-run visibility.
Company health alerts do not contribute to the personal inbox badge.
Run list responses, including summaries, retain `responsibleUserId`.

Live task and run toasts require personal task participation or an explicit user
mention, independently of read access. Agent ownership and responsible-user
attribution alone do not qualify. See [toast semantics](TOASTS.md).

Ownership split:

- **Core / Free:** permission key and scoped-grant enforcement; responsible-user resolution; default-open, disabled, and allowlist policy modes; archive/unarchive APIs; per-user archive persistence; resurfacing behavior; activity audit records; and stable denial codes.
- **Paperclip EE / Enterprise:** centralized policy administration beyond the per-user controls, organization-wide presets, policy simulation, bulk inbox operations, advanced compliance reporting, and richer administrative audit UX. EE may extend policy management surfaces but must not weaken core company boundaries, user policy restrictions, scoped grants, or audit requirements.

## 10. API Contract (REST)

All endpoints are under `/api` and return JSON.

## 10.1 Companies

- `GET /companies`
- `POST /companies`
- `GET /companies/:companyId`
- `PATCH /companies/:companyId`
- `PATCH /companies/:companyId/branding`
- `POST /companies/:companyId/archive`

On a Paperclip Cloud-managed instance, `POST /companies` returns `403` with
code `cloud_managed`; the trusted-header provisioning path and company import
routes remain the only company-creation paths there.

## 10.1.1 Organization navigation and Cloud invitations

Core's built-in organization switcher lists this instance's companies. An
installed plugin can replace it through the generic `organizationSwitcher`
slot. The built-in menu remains available when no unique usable contribution
exists. Core does not fetch or render Cloud portfolios in its switcher. Managed
hosts do not expose local company creation in that built-in menu; their extension
owns the creation action.

The Cloud Members-page invitation action still uses the following route:

- `GET /cloud/stacks`

The route exists only on a Cloud-managed instance, requires a trusted
`cloud_tenant` actor, and proxies the current actor's user id plus the current
stack id to the Cloud tenant portfolio endpoint. Client-supplied user ids are
never forwarded. Successful responses are cached briefly per user; self-hosted
instances return `404`.

On Cloud-managed instances, the Members page offers **Invite people** to the
current stack's owner/admin. It opens that stack's Cloud People settings with a
full-page navigation. The destination uses the configured Cloud origin and the
current stack from the authenticated portfolio. The action stays hidden until
that role is known, or when the portfolio request fails. Hiding the tenant-local
Invites tab does not hide this Cloud action.

## 10.2 Goals

- `GET /companies/:companyId/goals`
- `POST /companies/:companyId/goals`
- `GET /goals/:goalId`
- `PATCH /goals/:goalId`
- `DELETE /goals/:goalId` (soft delete optional, hard delete board-only)

## 10.3 Agents

Saving an existing agent's configuration with a healthy saved AI account checks
current account access, installation, provider/model compatibility, and environment
selection without allocating a computer or running a provider hello test. Use
**Test** to verify the runtime. Unverified legacy-account adoption, task connection
adoption, and Copilot's account-specific model checks retain their live validation.
A configuration save confirms persistence; it does not certify runtime readiness.

The Harness / Runtime configuration page offers **Upgrade runner** for existing
legacy Claude, Codex, and Grok Build agents when the target environment selects Paperclip
Runner by default. The action uses the normal authorized agent PATCH with
`runner: "paperclip"`, includes pending configuration edits, and retains the
model and compatible settings. A rejected conversion leaves saved configuration
unchanged and identifies unsupported fields. Successful conversion records a
configuration revision, clears incompatible session state, and preserves agent
identity, instruction files, credentials, run policy, and run history. Existing
agents never upgrade merely by visiting or saving unrelated configuration.

The Core setup wizard creates its agent record when the user submits the agent
name, before adapter selection, authentication, and runtime configuration.
Until the adapter is chosen, the held record uses a provisional adapter
(process with no command when enabled) and `metadata.setupAdapterPending: true`. Resuming such a record
returns to adapter selection with automatic runner selection. Choosing an adapter
updates the same record and clears that marker. Held Copilot records can select
the adapter before connecting an account; account checks still apply at connection
testing and final hire. Setup preserves server-assigned names, including numbered
duplicates. Name-only lookup does not adopt another unfinished record. `POST /companies/:companyId/agents` accepts a board-only `setupId`
(a UUID used as the agent ID). The record stays paused with a `setup` hold;
repeating that request reuses the same unfinished record. It starts no lifecycle
preparation and creates no hire approval. Instructions, task-assignment membership,
and creation activity are applied at final hire. Normal create requests keep their
existing behavior.

The wizard saves configuration on that record through `PATCH /agents/:agentId`.
To finish, it submits the final configuration to
`POST /companies/:companyId/agent-hires` with `setupAgentId`. Core validates the
configuration and completes the same record. Companies that require approval
receive a hire approval for that final configuration; other agents enter normal
preparation and verification. A setup record cannot be resumed into execution,
receive API keys, or authenticate as an agent. Its standard grants apply at hire.
Authorized retries recover the completed record and its existing hire approval;
they cannot replace the submitted configuration. Both setup entry points save
configuration on the record so the roster can reopen it with the same runner.
Resuming setup loads the server configuration before autosaving local edits.
Its saved environment is used for login, connection verification, and final hire.
Changing harnesses drops incompatible saved AI connections. Setup runtime updates
carry the current connection choice rather than retaining a superseded binding.
Connection tests use the setup ID to restore redacted environment values under
the setup creator's permissions; shared connections are installed only at hire.
Changing Claude authentication modes removes the previous mode's credentials.
Held setup records may omit provider details such as the Copilot model; final
hire still requires a complete provider configuration. Kimi API model, protocol,
and endpoint choices are also stored as nonsecret `adapterConfig.kimiApi` settings
so they can be restored while environment values remain redacted.
Credentials remain available for retry when a save response is lost. A confirmed
client rejection removes only newly staged credentials from that attempt.
Sandbox authentication and saved AI connections keep their existing flows.

- `GET /companies/:companyId/agents`
- `POST /companies/:companyId/agents`
- `GET /agents/:agentId`
- `PATCH /agents/:agentId`
- `POST /agents/:agentId/pause`
- `POST /agents/:agentId/resume`
- `POST /agents/:agentId/terminate`
- `POST /agents/:agentId/keys` (create API key)
- `POST /agents/:agentId/heartbeat/invoke`

## 10.4 Tasks (Issues)

- `GET /companies/:companyId/issues`
- `GET /companies/:companyId/issues/bulk?identifiers=SUP-1,SUP-2` (or `ids=<uuid>,<uuid>`)
- `GET /companies/:companyId/issues/summaries?ids=<uuid>,<uuid>`
- `POST /companies/:companyId/issues`
- `GET /issues/:issueId`
- `PATCH /issues/:issueId`
- `GET /issues/:issueId/access-grants`
- `POST /issues/:issueId/access-grants`
- `POST /issues/:issueId/access-grants/:grantId/revoke`
- `GET /issues/:issueId/documents`
- `GET /issues/:issueId/documents/:key`
- `PUT /issues/:issueId/documents/:key`
- `POST /issues/:issueId/documents/:key/lock`
- `POST /issues/:issueId/documents/:key/unlock`
- `GET /issues/:issueId/documents/:key/revisions`
- `DELETE /issues/:issueId/documents/:key`
- `POST /issues/:issueId/checkout`
- `POST /issues/:issueId/release`
- `POST /issues/:issueId/admin/force-release` (board-only lock recovery)
- `POST /issues/:issueId/comments`
- `GET /issues/:issueId/comments`
- `POST /companies/:companyId/issues/:issueId/attachments` (multipart upload)
- `GET /issues/:issueId/attachments`
- `GET /attachments/:attachmentId/content`
- `DELETE /attachments/:attachmentId`
- `GET /issues/:issueId/runner-goal?agentId=...`
- `POST /issues/:issueId/runner-goal/actions`

Bulk reads accept exactly one comma-separated `ids` or `identifiers` parameter
with 1–50 entries. They return `{ "issues": [/* compact issue list rows, in
requested order */], "missing": [/* unknown or unreadable requested keys */] }`.
The same company and per-issue read authorization as the regular issue routes
applies; missing and unauthorized keys are indistinguishable. Bulk reads use
ordinary list visibility (hidden, harness, and conversation issues are omitted;
plugin-operation issues are included, matching `GET /issues/:issueId`)
and do not hydrate ancestors, documents, workspaces, or work products. Within
a company, each API key, board session, user identity, or agent identity has a 30-request
budget per minute (separate from search); exhausted requests return `429`
with `Retry-After`. Invalid or over-cap requests return `400`.
Pollers should batch at most 50 identifiers per call instead of walking
`GET /issues/:issueId` for status. This endpoint does not migrate clients.

The runner-goal endpoints control an issue-scoped durable agent-session goal,
not a row in the company `goals` hierarchy. Reads return the effective agent,
negotiated capability, normalized goal snapshot, active-run state, pending
action, and revision. Mutations require a request id, assigned agent, expected
revision, and a negotiated action; they return `202`, replay the original result
for a duplicate request id, and return `409` with the current projection for a
stale revision or an unconfirmed unfinished-goal replacement. These controls do
not create issue comments.

The task-summary endpoint accepts one to five comma-separated UUIDs, normalizes
case and whitespace, and removes duplicates after validating the five-entry
bound. It returns accessible, non-hidden tasks in request order with only ID,
company ID, title, identifier, status, update time, and external-conversation
state. Missing, foreign-company and unauthorized tasks are omitted. Company
access and normal task-read authorization apply; task-bridge keys are denied.
Only the `ids` query parameter is accepted. Malformed, repeated, nested, empty
and oversized ID parameters return `400`, including mixed scalar/nested syntax.
Responses are private and not stored by HTTP caches. Reads do not trigger
full-detail enrichment, workspace inspection or execution recovery.

### 10.4.1 Atomic Checkout Contract

`POST /issues/:issueId/checkout` request:

```json
{
  "agentId": "uuid",
  "expectedStatuses": ["todo", "backlog", "blocked", "in_review"]
}
```

Server behavior:

1. single SQL update with `WHERE id = ? AND status IN (?) AND (assignee_agent_id IS NULL OR assignee_agent_id = :agentId)`
2. if updated row count is 0, return `409` with current owner/status
3. successful checkout sets `assignee_agent_id`, `status = in_progress`, and `started_at`

`POST /issues/:issueId/release` clears checkout and execution locks. For terminal
issues (`done` or `cancelled`), it preserves the assignee, status, and disposition
timestamps, including on repeated release. An `in_progress` card with a scheduled
monitor or an active recovery-carrier park keeps its status and agent assignee, so
its waiting path and owner grant survive release. Other unfinished issues clear the
agent assignee. A plain `in_progress` card returns to `todo`, the start-over reset
of a checkout that had not left a waiting path. Existing company access,
assignee/run ownership checks, and the `issue.released` activity event still apply.

`POST /issues/:issueId/admin/force-release` is an operator recovery endpoint for stale harness locks. It requires board access to the issue company, clears checkout and execution run lock fields, and may clear the agent assignee when `clearAssignee=true` is passed. The route must write an `issue.admin_force_release` activity log entry containing the previous checkout and execution run IDs.

## 10.5 Projects

- `GET /companies/:companyId/projects`
- `POST /companies/:companyId/projects`
- `GET /projects/:projectId`
- `PATCH /projects/:projectId`
- `GET /projects/:projectId/access-members`
- `POST /projects/:projectId/access-members`
- `DELETE /projects/:projectId/access-members/:memberId`

Project list, search, direct reads, and nested project routes apply private-project access. Non-members receive the same not-found behavior as missing projects.

## 10.6 Current-user Resource Memberships

- `GET /companies/:companyId/resource-memberships/me`
- `PUT /companies/:companyId/resource-memberships/me/projects/:projectId`
- `PUT /companies/:companyId/resource-memberships/me/agents/:agentId`

Request payload:

```json
{ "state": "joined" }
```

Allowed states are `joined` and `left`. Endpoints require a concrete board user and active company membership, reject agent API keys, and only mutate the caller's own sidebar visibility state. Joining/leaving is idempotent; missing rows read as `joined`.

## 10.7 Approvals

- `GET /companies/:companyId/approvals?status=pending`
- `POST /companies/:companyId/approvals`
- `POST /approvals/:approvalId/approve`
- `POST /approvals/:approvalId/reject`

## 10.8 Cost and Budgets

- `POST /companies/:companyId/cost-events`
- `GET /companies/:companyId/costs/summary`
- `GET /companies/:companyId/costs/by-agent`
- `GET /companies/:companyId/costs/by-project`
- `PATCH /companies/:companyId/budgets`
- `PATCH /agents/:agentId/budgets`

## 10.9 Activity and Dashboard

- `GET /companies/:companyId/activity`
- `GET /companies/:companyId/dashboard`

Dashboard payload must include:

- active/running/paused/error agent counts
- open/in-progress/blocked/done issue counts
- month-to-date spend and budget utilization
- pending approvals count

The dashboard agent cards show each linked task at most once. The server selects
distinct task cards from bounded active and recent run samples before it applies
the dashboard card limit. When multiple runs belong to one task, an active run
takes precedence over completed runs.
Runs without a linked task remain separate cards. The dashboard keeps the
count of additional distinct cards in its link to the live runs page, which
can show every run.

## 10.10 Error Semantics

- `400` validation error
- `401` unauthenticated
- `403` unauthorized
- `404` not found
- `409` state conflict (checkout conflict, invalid transition)
- `422` semantic rule violation
- `500` server error

## 10.11 Current Implementation API Addenda

The current app also exposes V1-supporting surfaces for:

- company-scoped summary slots for projects, the workspaces overview, project workspaces, and individual execution workspaces; execution-workspace slots are keyed by execution workspace id so a new workspace never inherits another workspace's summary
- issue thread interactions (`suggest_tasks`, `ask_user_questions`, `request_confirmation`, `request_checkbox_confirmation`, `request_item_verdicts`) with the open-default resolver contract in §9.8.1
- issue approvals, issue references/search, labels, read state, inbox/archive state, and work products
- task search uses shared PostgreSQL matching/ranking for company search and task-list quick search;
  all query terms contribute, quoted phrases stay literal, exact identifiers and direct title matches
  lead relevance ordering, and the UI preserves server result order (see `doc/SEARCH.md`)
- company search through `GET /companies/:companyId/search` plus agent-oriented bulk extraction through
  `GET /companies/:companyId/search/extract`; extraction accepts a server-escaped literal `contains`, optional
  server-owned URL expansion, issue/comment/document scopes, status/date filters, issue-level pagination, a
  bounded `matchesPerIssue` override for machine consumers, and explicit issue/match truncation flags
- execution workspaces, project workspaces, workspace runtime services, and workspace operations. Issue and
  workspace detail reads return persisted workspace state and runtime services with `deliveryState: unknown`;
  they do not inspect Git. The dedicated close-readiness route derives `deliveryState` as
  `merged_via_pr | merged_by_ancestry | unmerged | unknown` from a live scan. Where the provider has no ancestry
  inspection, automatic cleanup proves the finalized HEAD reached its captured destination through GitHub ancestry or an
  exact-head merged PR, including squash merges. Recorded PR work products are optional hints to that proof, but the automatic archive of provider storage also needs a [recorded merge](plugins/PLUGIN_RUNNER_EXECUTION.md#workspace-completion-and-maintenance). Fresh storage,
  recoverability, and lifecycle checks remain mandatory. The terminal workspace
  sweep selects terminal source issues in SQL before inspecting Git, and still requires a terminal
  subtree, cooldown, and no active run. A row with a recorded merged pull request also needs a clean
  worktree; it is archived with reason `issue_terminal` and its worktree is cleaned up.
  Before deletion the cleanup re-checks a clean worktree at the assessed HEAD on the recorded
  branch. A recorded branch that differs from the checked-out branch (the runtime's own branch,
  or a detached HEAD after a squash merge) passes only when no local ref has the recorded name,
  HEAD is an ancestor of the base ref or equals the `headSha` of a recorded merged pull request,
  and no HEAD commit is missing from every remote. A git error in these checks refuses cleanup.
  By default, every other archive changes the database row and no work-tree file:
  no worktree removal, file removal, branch deletion or runtime-service stop. Issue
  detachment follows the lifecycle rules owned by `doc/DEVELOPING.md`. Open linked
  issues prevent an isolated workspace from archiving even when they are outside
  its source tree.
  A no-PR row whose
  recorded branch is gone is still inspected with the existing default-branch fetch first, which
  updates remote-tracking refs, their reflog and `FETCH_HEAD`. These are a shared-workspace
  session (`issue_terminal | shared session record`, no delivery verdict and no Git), a row with no
  `pull_request` work product, no tracked change and no commit missing from the remote
  (`issue_terminal | terminal, clean, nothing unique`, or `issue_terminal | untracked files`), and a
  cwd that is missing or not a git repository (`issue_terminal | cwd does not exist` or
  `issue_terminal | cwd is not a git repository`, no Git). Unpushed commits or tracked modifications
  keep a no-PR row active. `PAPERCLIP_WORKSPACE_REAPER_DRY_RUN` runs the sweep read-only and
  fetch-free: it spawns read-only git inspection commands but changes no file, ref, reflog, index,
  `FETCH_HEAD` or database row, and logs each candidate's action and reason; `doc/DEVELOPING.md` owns its
  semantics. It is not an exact forecast of the live result. A later run never restores a record-only archived row; it is provisioned again, and a run
  that names the archived workspace but lands in a different checkout gets a run-log warning that the
  archived checkout is still on disk. A worktree directory that is already gone counts as removed:
  cleanup prunes the leftover git admin entry from the repo root and archives the workspace instead
  of leaving it in `cleanup_failed`. The sweep also retries terminal
  `cleanup_failed` refusals under the same safety gates, except the determinate refusal that the
  git worktree changed after delivery was verified: the sweep records it once, with one
  `execution_workspace.issue_terminal_cleanup_failed` row that carries `retrySuspended: true`, and
  retries it only after the row's status or cleanup reason changes. One exception: a row with that
  refusal that records a branch name and a merged pull request (status `merged`, non-blank
  `mergedAt`), and has no escalation in its lifecycle, gets a cleanup attempt when its checked-out
  branch differs from the recorded branch (a detached HEAD or a failed branch read counts as
  different); the cleanup gates are unchanged. The row is selected on each sweep until the
  end-of-sweep escalation records its marker, and one escalation pass marks at most 100 rows. By owner decision
  2026-11-16, that attempt may remove a stranded worktree only when the cleanup gate proves it
  landed and clean: a recorded merged PR, the recorded branch absent as a local ref, HEAD landed (an
  ancestor of the base ref, or equal to the head SHA of a recorded merged PR), 0 commits missing from
  every remote, no tracked changes, no untracked files, and HEAD equal to the assessed HEAD. The
  landed-branch acceptance lives in the cleanup gate (#1211); without it the gate refuses and nothing
  is removed. Every other stranded row is refused and escalated and is never removed. The escalation
  runs after candidate selection on purpose, so a row this attempt removes is intentionally not
  escalated; a row it keeps is escalated and not selected again. Every other refusal is retried
  at most 5 times per archive lifecycle; the wait after attempt N is 10 minutes times 2^(N-1), and the
  attempt that reaches the ceiling carries `retrySuspended: true`. A `cleanup_failed` row whose reason
  is the bare `issue_terminal` (a cleanup that kept the directory without a warning) counts as such a
  refusal. Each failure row records the
  lifecycle generation it counts against. A stranded row (the determinate refusal, or another refusal
  at the ceiling) is escalated once per lifecycle generation: a system comment on the source issue
  states that the workspace stays in `cleanup_failed` with its worktree, branch and files, that the
  board and the issue assignee look at it, and that only the terminal workspace sweep removes a
  stranded worktree, when its cleanup gate proves the work landed and the worktree clean; it asks no
  one to delete, archive or return the workspace. An
  `execution_workspace.issue_terminal_cleanup_escalated` row marks it. Each live sweep runs this
  escalation, so rows stranded before it shipped are escalated too. The escalation re-reads the source
  issue under the workspace lifecycle lock and skips a reopened issue. The escalation and the backfill
  never write the workspace row and never call a cleanup, removal, release or return function. Reopening the source issue
  records activity but does not restore that workspace.
  The default-off `PAPERCLIP_WORKSPACE_REAPER_RECLAIM_CLEAN_WORKTREES` flag widens
  deletion only to isolated, attached, clean no-PR Git worktrees inside the
  canonical repository `.paperclip/worktrees/` root, with no untracked or ignored
  data and fresh fetched-origin reachability. Odd/relative paths, empty provider
  refs and detached/branchless trees remain record-only. Canonical equal or
  descendant references across companies and open linked issues block deletion,
  checked inside the removal transaction with exclusion against concurrent
  publication. Ancestor primary checkouts remain usable. Remote sandbox paths
  are excluded; unreadable local references keep the candidate. Origin fetches
  disable prompts and time out after 60 seconds. Only widened deletion takes
  host-wide table locks; default cleanup and record-only archives do not.
  Dry run reports potential widened deletion as `not_previewed`, not a
  record-only archive. `doc/DEVELOPING.md` owns the flag, locking and rollback limits.
  Before that, terminal isolated worktrees are compacted: ignored, untracked dependency, build, and cache directories
  are removed while the workspace, its branch, and all source changes stay, and reuse regenerates them.
- task watchdog configuration and reusable watchdog issue orchestration for explicitly watched issue subtrees
- routines and scheduled/API/webhook triggers
- plugin installation, configuration, state, jobs, logs, webhooks, and plugin database namespace migration
- company import/export preview/apply, feedback export/vote routes, instance backup/config routes, invites, join requests, memberships, and permission grants
- company skill policy read/replace/reset/simulation, enforced by the same core evaluator used by skill mutation routes
- decision queues and per-attention-item triage:
  - `GET|POST /companies/:companyId/decision-queues`
  - `PATCH /companies/:companyId/decision-queues/:key`
  - `GET|POST /companies/:companyId/decision-queues/:key/items`
  - `DELETE /companies/:companyId/decision-queues/:key/items/:sourceKind/:sourceId`
  - `GET /companies/:companyId/decision-queue-seed-rules`
  - `GET|PUT /companies/:companyId/decision-triage/:sourceKind/:sourceId`
  - `PATCH /companies/:companyId/decision-retention/:sourceKind/:sourceId` (Keep)
  - `POST /companies/:companyId/decision-retention/:sourceKind/:sourceId/archive|revive`
  - `POST /companies/:companyId/decision-archive-proposals`

Queue and triage mutations accept board non-viewers and active standard-scope agents, apply responsible-user intersection for run JWTs, and reject low-trust, `task_bridge`, and `skill_test` contexts. Missing, cross-company, and unauthorized attention sources share the same not-found response.

The attention feed returns server-computed `shelf`, `retentionDays`, `keep`, `archivedAt`, and `retentionVersion` fields. Archived rows are excluded by default and selected with `archived=true`. Bulk archive proposals bind the exact source identities, per-item reasons, activity timestamps, and expected retention versions into the signed decisions-v1 target snapshots; acceptance re-authorizes both proposer and decider and commits all rows or none.

## 11. Heartbeat and Adapter Contract

## 11.1 Adapter Interface

```ts
interface AgentAdapter {
  invoke(agent: Agent, context: InvocationContext): Promise<InvokeResult>;
  status(run: HeartbeatRun): Promise<RunStatus>;
  cancel(run: HeartbeatRun): Promise<void>;
}
```

### Local adapter engine availability

For the legacy Codex, Claude, Gemini, and Kimi local adapters, an omitted engine
or legacy `auto` value selects ACP deterministically. Missing prerequisites or
ACP execution failures fail the run; they must not launch a different engine
with different session, permission, or sandbox semantics. CLI execution requires
explicit selection. Environment tests report the same engine availability error
as execution. Codex CLI defaults permit workspace writes and network access for
Paperclip coordination without disabling its sandbox; explicit operator
restrictions and execution-target network denials remain effective.

### Experimental personal Muse Runner provider

The `paperclip_runner` adapter can select `provider: "muse"` behind the default-off
Muse and native Runner gates. This connects personal Meta Muse through a
company- and named-agent-bound receiver, distinct from human-authorized MCP.
Pairing, detector contact, and a verified background reply are separate setup
milestones. Idle first-party collaboration retains both agent and authorizing
user permissions; task execution additionally requires the admitted native run.
Only one assignment may execute per connection, and unresolved remote work or
native effects block overlap across cancellation, reconnect, and provider changes.
Remote interruption and external usage remain unconfirmed or unavailable unless
supported by evidence. Release requires the live journeys and bounded cadence
qualification in [Personal Muse receiver](muse-personal-agent.md).

## 11.2 Process Adapter

Config shape:

```json
{
  "command": "string",
  "args": ["string"],
  "cwd": "string",
  "env": {"KEY": "VALUE"},
  "timeoutSec": 900,
  "graceSec": 15
}
```

Behavior:

- spawn child process
- stream stdout/stderr to run logs
- mark run status on exit code/timeout
- cancel sends SIGTERM then SIGKILL after grace

## 11.3 HTTP Adapter

Config shape:

```json
{
  "url": "https://...",
  "method": "POST",
  "headers": {"Authorization": "Bearer ..."},
  "timeoutMs": 15000,
  "payloadTemplate": {"agentId": "{{agent.id}}", "runId": "{{run.id}}"}
}
```

Behavior:

- invoke by outbound HTTP request
- 2xx means accepted
- non-2xx marks failed invocation
- optional callback endpoint allows asynchronous completion updates

## 11.4 Context Delivery

- `thin`: send IDs and pointers only; agent fetches context via API
- `fat`: include current assignments, goal summary, budget snapshot, and recent comments

## 11.5 Recovery Work Classes

Status-only recovery coordination must include guard context that prevents deliverable work and document or plan updates (`allowDeliverableWork: false`, `allowDocumentUpdates: false`, `resumeRequiresNormalModel: true`). Recovery work classes do not select or change the agent model.

Failed source-work retries, process-loss retries, transient or scheduled retries, max-turn continuations, source-assignee continuations, and downstream source-work child, requeue, or resume contexts use the agent's configured model. If status-only recovery repairs liveness while actual work remains, the next live continuation path must be a separate worker run.

## 11.6 Scheduler Rules

Per-agent schedule fields in `adapter_config`:

- `enabled` boolean
- `intervalSec` integer (minimum 30)
- `maxConcurrentRuns` integer; new agents default to `20`; scheduler clamps configured values to `1..50`

Scheduler must skip invocation when:

- agent is paused/terminated
- an existing run is active
- hard budget limit has been hit

Paid-operation settlement and receipt ingestion use operation-scoped transactions.
They do not acquire the company accounting mutex or update shared company/agent
spend counters. The ledger, reservation transition and accounting acknowledgement
commit atomically. Duplicate evidence uses stable identities; a conflicting
receipt is not another charge. Monthly and lifetime totals read the canonical
ledger and retained historical baselines.

Admission reads current company, agent and project controls plus coherent budget
exposure. Reservations record an operation's estimated obligation, rather than
an exclusive claim on shared remaining capacity. Concurrent admissions may see
the same available balance and both start. Budget enforcement is best effort,
not a guaranteed bound on final billed spend. Manual Stop, lifecycle authority,
permissions and provider-dispatch ownership retain their final gates.

Financial changes append independent durable evaluation inputs. The existing
worker coalesces notifications over one second and publishes budget holds,
incidents and durable Stop intent from a consistent snapshot. Policy/control
publication is fenced separately from settlement. Inputs arriving or committing
later stay pending; no global sequence watermark consumes them. Limited-budget
admission refuses relevant unevaluated inputs older than fifteen seconds.
Unchanged idle decisions do not expire; unknown accounting retains its separate
conservative admission restriction. Provider reporting and cancellation delays
remain additional to evaluation lag. Cancellation delivery is asynchronous and
scoped; committed per-run Stop survives policy changes and restart until existing
stop proof succeeds. Budget resume cannot clear a manual hold.

Accepted cumulative per-run usage checkpoints contribute observed running spend
before the final ledger charge. Admission counts each unfinished operation's
maximum of its reservation and observed spend; hard stops count actual ledger
and observed running spend, rather than reservation estimates. Final settlement
atomically replaces the observation with the ledger charge. Incomplete or unknown
accounting remains conservative. Mid-run enforcement depends on provider usage
reports or existing supported pricing; providers reporting only at completion
cannot offer exact mid-call spend detection.

Legacy execution records a renewable controller lease when claiming a queued run,
before provisioning. A live lease protects the run during overlapping service
deployments. An expired controller loses dispatch authority; a recovery worker
must establish that the previous execution stopped before starting a successor.

## 11.7 Durable agent session goals

Runner Protocol v2 negotiates a required `sessionGoals` capability and typed
`session.goal.*` commands and events. PRP v1 sessions remain supported and are
goal unsupported. The Codex app-server driver maps controls to
`thread/goal/get`, `thread/goal/set`, and `thread/goal/clear`; it observes
provider-created goal notifications and reconciles with an authoritative get
after each turn. An active goal suppresses premature run terminalization while
autonomous turns continue. The Paperclip runner's persistent ACP backend opts
in through the `_session/goal` extension and advertises its exact action subset.
Its pinned Codex/Claude executables retain the runner's Linux x64 qualification
requirement. Direct `codex_local` and `claude_local` adapters currently have no
live goal controller and remain unsupported, even when their underlying ACP
package exposes goals. Goal actions never change an agent's adapter, model,
permission policy, or rollout settings to manufacture support. CLI, one-shot
ACP, and providers without the structured extension remain unsupported.

When a goal heartbeat settles, the runner suspends its durable authority even
under a warm lifecycle policy. Paused, blocked, completed, and rollover goals
must survive controller restart without relying on an in-memory warm owner.
The next run resumes the same provider session through the existing verified
checkpoint and authority-rotation path.

The board composer treats `/goal` as an action command rather than Markdown or
comment text. It is capability-aware, and the issue thread renders durable goal
status and controls immediately above the composer. Goal completion enters the
normal run-result/completion arbitration path and does not directly close the
issue.

## 12. Governance and Approval Flows

## 12.1 Hiring

1. Agent or board creates `approval(type=hire_agent, status=pending, payload=agent draft)`.
2. Board approves or rejects.
3. On approval, server creates agent row and initial API key (optional).
4. Decision is logged in `activity_log`.

Board can bypass request flow and create agents directly via UI; direct create is still logged as a governance action.

## 12.2 CEO Strategy Approval

1. CEO posts strategy proposal as `approval(type=approve_ceo_strategy)`.
2. Board reviews payload (plan text, initial structure, high-level tasks).
3. Approval unlocks execution state for CEO-created delegated work.

Before first strategy approval, CEO may only draft tasks, not transition them to active execution states.

## 12.3 Board Override

Board can at any time:

- pause/resume/terminate any agent
- reassign or cancel any task
- edit budgets and limits
- approve/reject/cancel pending approvals

## 12.4 Connection Tool Reviews

Ask-first connection calls use a server-owned tool-action confirmation linked to
the authoritative action request. The task feed retains a stable record; dismissal
only hides the pending card above the composer. The ordinary composer remains
available while the card is open. Task and Connections decisions share one
transaction. Approval runs stored, signed arguments once; decline runs nothing.
The human decision remains distinct from provider execution success or failure.

Always allow remembers the same agent, connection, and action, restricted to the
current project when present, with future argument values permitted. Explicit
denials, revoked access, catalog-definition changes, and formal approval gates
remain effective. A durable continuation receipt resumes eligible task context
with the recorded outcome after the agent yields. Uncertain interrupted execution
is surfaced without automatic replay. See [Task reviews](connections/TASK-REVIEWS.md)
for contracts, recovery behavior, Storybook, and acceptance workflows.

## 13. Cost and Budget System

## 13.1 Budget Layers

- company monthly budget
- agent monthly budget
- optional project budget (if configured)

## 13.2 Enforcement Rules

- soft alert default threshold: 80%
- at 100%, the asynchronous evaluator triggers:
  - set agent status to `paused`
  - block new checkout/invocation for that agent
  - emit high-priority activity event

Board may override by raising budget or explicitly resuming agent.

Native runs retain final usage receipts during a bounded accounting-only drain
after a governed wait cancels provider work. This does not accept late messages,
tool calls, or new completion proposals. Missing or incomplete receipts continue
to block budget admission.
A controller that detaches for server restart loses checkpoint and completion
write authority. A closing event stream is not proof that the governed run
finished; the replacement controller must adopt and settle the original run.

Complete direct Anthropic API receipts for `claude-sonnet-5` can use a versioned
list-price estimate when the provider supplies no run price. The receipt records
the rates and assumptions. Aggregate cache writes use the one-hour rate because
their TTL is unknown. Estimates are not invoices. Other models, billers, unknown
billing types, and incomplete receipts remain unpriced.

## 13.3 Cost Event Ingestion

`POST /companies/:companyId/cost-events` body:

```json
{
  "agentId": "uuid",
  "issueId": "uuid",
  "provider": "openai",
  "model": "gpt-5",
  "inputTokens": 1234,
  "outputTokens": 567,
  "costCents": 89,
  "occurredAt": "2026-02-17T20:25:00Z",
  "billingCode": "optional"
}
```

Validation:

- non-negative token counts
- `costCents >= 0`
- company ownership checks for all linked entities

## 13.4 Rollups

Read-time aggregate queries are acceptable for V1.
Materialized rollups can be added later if query latency exceeds targets.

The Costs overview distinguishes unknown billing categories, missing model/price
data, and terminal runs awaiting final receipts. Bounded, company-scoped details
load on demand at `GET /companies/:companyId/costs/data-quality`. Entries link to
the run and, where applicable, agent configuration for future usage. Normal
credits and fixed billing are not unknown billing warnings. Unavailable historic
prices require no cleanup and must not be presented as zero-cost receipts.

`POST /companies/:companyId/costs/retry-accounting` accepts a run ID, requires a
board cost reader with a non-viewer membership, and uses the existing audited,
idempotent accounting service. It never executes an agent. The UI offers retry
only when the saved run is eligible to record costs. Missing final usage changes
its display label after fifteen minutes; elapsed time never settles the debt or
discards a late receipt. Raw provider errors and credentials are excluded from
cost details. ACP usage retains the runtime-selected model, including defaults;
conflicting before/after model IDs do not authorize a single-model estimate.
Remote OpenCode billing uses only credentials forwarded to the execution target.
Cost detail reads use company-scoped partial indexes matching their filters and
sort order. Provider and biller cards retain estimate and missing-price labels;
an accounting retry confirmation survives removal of the resolved cost gap.

## 14. UI Requirements (Board App)

V1 UI routes:

- `/` dashboard
- `/companies` company list/create
- `/companies/:id/org` org chart and agent status
- `/companies/:id/tasks` task list/kanban
- `/companies/:id/agents/:agentId` agent detail
- `/companies/:id/costs` cost and budget dashboard
- `/companies/:id/approvals` pending/history approvals
- `/companies/:id/activity` audit/event stream

Required UX behaviors:

- global company selector
- quick actions: pause/resume agent, create task, approve/reject request
- conflict toasts on atomic checkout failure
- no silent background failures; every failed run visible in UI

Cold opens of ordinary tasks show the instruction and recent conversation before
related metadata and historical run activity. Earlier messages and diagnostics
load through **More messages**. Messages observed while the task stays open remain
visible; deep links still load their target. Compact reads retain the full reads'
authorization and redaction rules. Agent Chat and the classic task interface keep
their existing history behavior.

Regular task chats and Agent Chat keep requests as compact, reopenable entries
at their original position in the feed. Dismissing any composer request clears
its form and pending reminder, including completion reviews, confirmations,
checkbox choices, suggested tasks, item verdicts, and runtime requests. Saved
interactions persist `dismissedAt` and `dismissedByUserId` through a board-only,
company-scoped endpoint with task-access, resolver-audience, and current review-policy
checks and an activity record. Review policy is checked under the task-row lock.
Dismissal never creates an answer, decision, execution, or continuation wake.
Raw runtime requests retain browser-local dismissal; reopening restores the
original request and draft. A failed save leaves the request open with an error.

A saved ordinary question becomes historical after a newer human task message
or explicit human dismissal. It remains answerable after completion without
reopening work or waking the agent. Dismissed ordinary requests, including native
completion reviews, no longer gate task completion; completion expires their
non-question cards through the existing lifecycle. Cancellation still expires
all pending requests. Agents must not repeat reminders for dismissed requests.
Tool actions, secret proposals, connection authorization, company-enforced
resolver restrictions, document/plan approvals, and separately configured review
stages retain their authority gates. Dismissal does not authorize their actions;
agents continue independent work without repeating the deferred request.

## 15. Operational Requirements

## 15.1 Environment

- Node 24.11+
- `DATABASE_URL` optional
- if unset, auto-use embedded PostgreSQL under `~/.paperclip/instances/default/db`

## 15.2 Migrations

- Drizzle migrations are source of truth
- local/dev startup applies pending migrations automatically where supported
- `pnpm db:migrate` applies pending migrations manually
- no destructive migration in-place for V1 upgrade path

## 15.3 Logging and Audit

- structured logs (JSON in production)
- request ID per API call
- every mutation writes `activity_log`

## 15.4 Reliability Targets

- API p95 latency under 250 ms for standard CRUD at 1k tasks/company
- heartbeat invoke acknowledgement under 2 s for process adapter
- no lost approval decisions (transactional writes)

## 16. Security Requirements

- store only hashed agent API keys
- redact secrets in logs (`adapter_config`, auth headers, env vars)
- forward authorized semantic tool arguments unchanged, including credential-bearing document and instruction content; the provider harness owns credential-content policy, and diagnostic redaction must not act as a save or execution gate
- CSRF protection for board session endpoints
- rate limit auth and key-management endpoints
- strict company boundary checks on every entity fetch/mutation
- restricted `skill_test` and `task_bridge` keys cannot enumerate company-wide run telemetry, workspace-operation logs, or the company secret catalog
- HTTP adapters use DNS-pinned outbound requests, reject redirects and link-local/metadata targets, and require an exact server-owner origin allowlist for private destinations
- external instruction bundle roots and exports that read them require instance-admin access; managed company-scoped bundles remain available through normal company authorization
- agent-authenticated callers cannot persist host-executed workspace commands, and restricted keys cannot invoke preconfigured workspace runtime controls

## 17. Testing Strategy

## 17.1 Unit Tests

- state transition guards (agent, issue, approval)
- budget enforcement rules
- adapter invocation/cancel semantics

## 17.2 Integration Tests

- atomic checkout conflict behavior
- approval-to-agent creation flow
- cost ingestion and rollup correctness
- pause while run is active (graceful cancel then force kill)

## 17.3 End-to-End Tests

- board creates company -> hires CEO -> approves strategy -> CEO receives work
- agent reports cost -> budget threshold reached -> auto-pause occurs
- task delegation across teams with request depth increment

## 17.4 Regression Suite Minimum

A release candidate is blocked unless these pass:

1. auth boundary tests
2. checkout race test
3. hard budget stop test
4. agent pause/resume test
5. dashboard summary consistency test

## 18. Delivery Plan

Current implementation note: the milestones below describe the original V1 sequencing. Several systems originally framed as future work have since shipped or advanced materially, including issue documents/interactions, blockers, routines, execution workspaces, import/export portability, authenticated deployment modes, multi-user basics, and the local/self-hosted plugin runtime.

## Milestone 1: Company Core and Auth

- add `companies` and company scoping to existing entities
- add board session auth and agent API keys
- migrate existing API routes to company-aware paths

## Milestone 2: Task and Governance Semantics

- implement atomic checkout endpoint
- implement issue comments and lifecycle guards
- implement approvals table and hire/strategy workflows

## Milestone 3: Heartbeat and Adapter Runtime

- implement adapter interface
- ship `process` adapter with cancel semantics
- ship `http` adapter with timeout/error handling
- persist heartbeat runs and statuses

## Milestone 4: Cost and Budget Controls

- implement cost events ingestion
- implement monthly rollups and dashboards
- enforce hard limit auto-pause

## Milestone 5: Board UI Completion

- add company selector and org chart view
- add approvals and cost pages

## Milestone 6: Hardening and Release

- full integration/e2e suite
- seed/demo company templates for local testing
- release checklist and docs update

## 19. Acceptance Criteria (Release Gate)

V1 is complete only when all criteria are true:

1. A board user can create multiple companies and switch between them.
2. A company can run at least one active heartbeat-enabled agent.
3. Task checkout is conflict-safe with `409` on concurrent claims.
4. Agents can update tasks/comments and report costs with API keys only.
5. Board can approve/reject hire and CEO strategy requests in UI.
6. Budget hard limit auto-pauses an agent and prevents new invocations.
7. Dashboard shows accurate counts/spend from live DB data.
8. Every mutation is auditable in activity log.
9. App runs with embedded PostgreSQL by default and with external Postgres via `DATABASE_URL`.

## 20. Post-V1 Backlog (Explicitly Deferred)

- cloud-grade plugin marketplace/distribution
- richer workflow-state customization per team
- milestones/labels/dependency graph depth beyond V1 minimum
- realtime transport optimization (SSE/WebSockets)
- public template marketplace integration (ClipHub)

## 21. Company Portability Package (V1 Addendum)

V1 supports company import/export using a portable package contract:

- markdown-first package rooted at `COMPANY.md`
- implicit folder discovery by convention
- `.paperclip.yaml` sidecar for Paperclip-specific fidelity
- canonical base package is vendor-neutral and aligned with `docs/companies/companies-spec.md`
- common conventions:
  - `agents/<slug>/AGENTS.md`
  - `teams/<slug>/TEAM.md`
  - `projects/<slug>/PROJECT.md`
  - `projects/<slug>/tasks/<slug>/TASK.md`
  - `tasks/<slug>/TASK.md`
  - `skills/<slug>/SKILL.md`

Export/import behavior in V1:

- export emits a clean vendor-neutral markdown package plus `.paperclip.yaml`
- projects and starter tasks are opt-in export content rather than default package content
- recurring `TASK.md` entries use `recurring: true` in the base package and Paperclip routine fidelity in `.paperclip.yaml`
- Paperclip imports recurring task packages as routines instead of downgrading them to one-time issues
- export strips environment-specific paths (`cwd`, local instruction file paths, inline prompt duplication) while preserving portable project repo/workspace metadata such as `repoUrl`, refs, and workspace-policy references keyed in `.paperclip.yaml`
- export never includes secret values; env inputs are reported as portable declarations instead
- export preserves explicit company skill policy and retained legacy skill grants in `.paperclip.yaml`; absence of policy remains the open default
- import supports target modes:
  - create a new company
  - import into an existing company
- import recreates exported project workspaces and remaps portable workspace keys back to target-local workspace ids
- import forces imported agent timer heartbeats off so packages never start scheduled runs implicitly
- import supports collision strategies: `rename`, `skip`, `replace`
- import supports preview (dry-run) before apply
- import preview reports skill-policy and legacy-grant mappings before apply and rejects unknown policy schema versions
- GitHub imports warn on unpinned refs instead of blocking

## Agent visual identity

Agent appearances are stable, versioned ClipLab end-cap personas, separate from
behavioral instructions. Compact surfaces use on-demand cached PNG URLs; larger
placements may use a lazy live character. See [agent-personas.md](agent-personas.md)
for persistence, migration, rendering, and integration contracts.
### Task-backed agent chat (2026-09-10)

Ordinary task and routine runs in standard mode may publish with
`send_chat_message({body,idempotencyKey})` or `POST /api/agents/me/chat/messages`.
The authenticated company, agent and run responsible human determine the sole
destination. Recheck execution ownership, membership, task/destination access
and canonical source privacy at commit. Reject missing recipients, restricted
source tasks, Ask/planning/review/watchdog runs and stopped runs. The shared
comment-write boundary enforces the fixed conversation agent.
Skill-test and task-bridge credentials cannot publish into standing chats.
Persisted skill-test run boundaries remain in force after a task-mode change.
Preserve the credential and external-user access intersection and recheck key
revocation, scope and responsible-person identity before commit.
Each new delivery charges the shared per-run cross-issue influence cap in the
same transaction. Retries, conflicting content and receipt-only recovery do not
spend another slot. Cap exhaustion returns the canonical 429 response and leaves
no message or newly created conversation behind.

The chat messaging service atomically creates a waiting conversation if needed
and commits an attributed issue comment and audit record. Agent request IDs are
unique per conversation and author; keys incorporate the source task for retries
across runs, and changed content conflicts. Server-authored provenance identifies
the source task and run. Existing events refresh discovery, messages and unread
projections. Source execution transcripts remain outside the chat's linked-run
history. There is no delivery worker, message outbox or extra model turn.

Sending does not change task disposition, cancel/settle a chat turn or suppress
automatic handoff completion notifications. `/new` permits future background
messages in the current history. Ordinary chat replies retain session checks.
Chat list/detail responses use per-user read state before human participation;
the foreground chat marks rendered messages read through an optional comment
cutoff, retaining unseen concurrent arrivals. Existing navigation ordering is
preserved with accessible unread dots and an aggregate Chat indicator.
Agent Chat is available to every person; external channels, push/email and private-chat
redesign are outside this contract.

`enableAgentChat` is a retired compatibility key. Agent Chat is always available for Cloud and self-hosted instances, including existing people and instances with stored or managed off values. Conversation containers remain issues, unique by `(company_id, conversation_agent_id, conversation_user_id)`. The authenticated board actor supplies ownership; local trusted mode uses `local-board`. Ordinary company task access applies. A conversation's agent assignment and identity are immutable through ordinary updates; terminal status mutations are rejected.

`GET /api/companies/:companyId/chats/:agentRef` reads an existing conversation or null. `POST` atomically resolves its issue when adding a chat or on first send/upload. `GET /api/companies/:companyId/chats` lists only the current board user’s conversations in that company, subject to ordinary issue read access. The Chat navigation opens a searchable secondary sidebar with agent avatars and a picker for starting or reopening the same per-agent conversation. Existing issue comment, attachment, document, interaction, and run APIs apply thereafter. User chat comments require an idempotent UUID `clientRequestId`. Conversation delivery preserves comment order through the existing issue execution queue; the durable comment outbox repairs the commit-to-enqueue crash window.

The Chat navigation entry reopens the last agent conversation visited by the current user in the current company. The browser keeps this recent order and any existing conversation ID locally; unavailable agents and removed conversations are skipped. An agent chat that has no issue yet can still reopen from the agent roster. The agent chooser remains the landing view when no saved chat is available.

The server owns conversation state: `waiting` plus `in_review` denotes a healthy idle conversation, and `active` denotes an unanswered or executing turn. Successful replies settle a turn; they do not finish the issue. Idle containers are excluded from execution-work counts, ordinary task lists, timer work, and recovery invocations. Failed/unanswered turns retain normal handling. Child completion never wakes or completes the conversation. Search and direct task access preserve history.

Explicit pending interactions in these conversations, including agent question forms,
remain in the canonical attention feed under the existing company, task-read, and
addressee checks. A conversation's idle review status or ordinary question text
alone does not create attention. Answered forms leave pending attention and remain
in decision history.

Standalone `/new` is an ordered queue command with no model response. It advances a durable session generation and boundary comment, resets only this issue's provider context, and preserves the issue ID and history. Each `/new` comment resets once: a retry of the run that stamped it completes idempotently, but a different run adopting an already-consumed `/new` is cancelled with `conversation_reset_already_applied` and writes no second reset. A board operator's Stop on a turn queues no immediate recovery re-wake, so Stop followed by `/new` does not restart the stopped turn. Generation checks reject stale context writes and replies. Fresh replay excludes earlier messages and summaries. The shared transcript renders a session divider.

Chat prompts retain agent instructions and tools while directing clarification and task creation. Substantial execution belongs to linked, assigned ordinary issues. Ask mode remains non-mutating. The retired feature flag cannot prevent turns, resets, or discovery. Ordinary authentication, company and conversation ownership, privacy, run authority, and execution admission checks still apply.

### Agent chat project handoff (2026-09-11)

Chat supports research and full plan drafting/revision in its existing plan document. On handoff, each ordinary assigned task receives the relevant plan in its own `plan` document, committed with task creation before execution is scheduled. The source plan remains in the conversation. Plan acceptance hands off execution; it never switches the conversation into implementation.

Chat instructions require selecting a suitable project, reusing an existing one where appropriate. The project requirement is prompt-only; ordinary projectless tasks remain supported. New parent relationships beneath conversation tasks are rejected by task services, including direct API creation and reparenting. Existing children remain readable/editable and can be moved elsewhere. The Subtasks panel is unchanged.

The `create_project` runtime tool uses the normal project API with durable idempotency. `list_projects` and `list_project_repositories` support selection. Multiple `repositoryIds` select authorized catalog entries; multiple HTTPS GitHub `repositoryUrls` register existing repositories absent from the catalog. IDs and URLs may be combined, but cannot accompany an explicit `workspace`. URLs do not create repositories on GitHub or grant credentials. Execution uses normal repository access rules. Repository IDs are revalidated against the authenticated run's responsible user and connection grants. Agents should consider proper available repositories, clarify material ambiguity, and use repository-free projects when appropriate for non-code work.

Confirmed project creation appears as a durable card in the shared task transcript, including selected repository links. Tasks are linked inline. Failed creation never produces a success card. Tool evals cover planning/handoff, project/repository selection, retries, permission and mode denials, and ordinary delegation regressions using the production chat directive.

### User continuation after execution recovery stops

An authenticated user message, a validated undelivered native message queue, or an exact failed-run Retry can start a fresh
native or legacy conversation turn once the prior execution is confirmed stopped. Retain the source history and uncertain
action outcomes; do not replay tool calls or reset the failed incident's automatic
retry budget. Existing pause, approval, budget, ownership, and dependency gates
remain in effect. See `doc/execution-semantics.md` for admission and stop-proof
requirements.
The task recovery notice offers Retry for eligible failures and verified native
startup cancellations, with failed attempts explained inline. Preparing native
turns keep the Steer label. Steer and Interrupt immediately move the submitted
messages from the composer queue into the conversation while delivery proceeds.
Provider acknowledgement remains authoritative; failed delivery restores the
latest queue with an inline error. Neither action produces a toast.

### Managed AI authentication

AI credentials can be adopted into the existing Connections system. A typed
`runtimeConfig.aiConnection` selects the responsible user’s personal default, an
explicit shared grant. The existing human-audience and agent-access permissions
apply; AI credentials have no separate agent-delegation exception. Selection preserves
harness/model routing and fails closed without ambient credential fallback.
Legacy agents retain their authentication until validated adoption. See
[AI Connections](connections/AI-CONNECTIONS.md) for company isolation, compatible
methods, lifecycle, runtime enforcement, and migration details.

AI connections support concurrent runs and account tests. Admission does not
take an account execution lock or wait for another runtime's credential cleanup.
Private runtime homes remain independent. Credential writeback still checks the
active grant and saved generation before an atomic update.

Missing personal AI credentials detected before adapter dispatch also produce
the inline connection card. Every missing binding must belong to the same
compatible AI provider. The responsible user connects their own account and
explicitly adopts Connections; another user's onboarding key is never reused.
Acceptance resumes only the matching configuration-blocked task through durable
continuation delivery. Unrelated configuration gaps retain operator recovery.

The selected AI connection supports an on-demand usage probe through the common
connection service, independent of legacy/native execution. The board usage
endpoint rechecks company membership and the credential's human audience before
reading its stored token. Report all returned allowance windows, model/feature
scope, reset times, exhaustion and overage observations; missing values remain
unknown and unsupported methods/provider failures are explicit. The account
detail's Check usage action triggers the probe. No automatic detection, routing,
budget enforcement, credential refresh or credit purchase follows from it.

Provider login failures create a provider-specific Connections card on the task
when the run fails, before generic recovery retries. Reconnect preserves account
identity and permissions. Compatible legacy agents may explicitly adopt a
validated connection inline; late failures must not invalidate newer credentials.

### External channel failure scope

Publication, provider-reply, and form-open permission failures fail the affected
operation. An unclassified provider 403 does not establish that the whole
connection is unusable. Known destination failures quarantine only that resource;
provider rate limits retain their retry deadlines. Confirmed authentication
failures put the endpoint in attention and mark connection health failed without
changing the connection's enabled setting. Admission and background reconciliation
block sends, assigned channel tools, and background receiver restart until
credentials are repaired. Signed provider lifecycle events remain admissible so
installation revocation still takes effect during an authentication stop.
Explicit disable and disconnect retain their existing behavior.

### Task-bound email

AgentMail is a default connection and does not require the experimental chat
setting. It extends the conversation/task pipeline with explicit email publication. Each owned inbox/provider thread binds one task;
external email senders do not gain board authority. Incoming correspondence uses
the assigned agent's normal execution controls. Internal task activity never
implicitly sends email. New outgoing conversations create child tasks and durable
send intents before provider contact. The board directs email work through the
normal task conversation; rich email cards show the correspondence and delivery
outcomes without a separate email composer. See
[AgentMail connections](connections/AGENTMAIL.md) for setup, transports, recovery,
authorization, and the API/CLI contract.

### Experimental iMessage Photon channel

A Photon Cloud project can represent one agent through the existing
experimental channel subsystem. DMs and explicitly enabled groups create or
continue task-bound conversations. Linked sender identity is the default;
telephone numbers, email addresses, names, and group membership do not grant
Paperclip authority. Photos/files and ordinary questions/confirmations use the
existing attachment, interaction, continuation, and publication contracts.
Pause and Disconnect govern runtime behavior independently of the UI gate.
Local Mac access, unsolicited conversations, and SMS/RCS
fallback are excluded. Live qualification is required before release readiness.
Pro shared allocation supports DMs only, with sender enrollment in Photon and
separate identity linking in Paperclip. Shared channels reserve one project, not
a pool phone number; group admission and publication are disabled. Dedicated
allocation retains one selected number and individually enabled groups.

iMessage task completion ends a turn, not its conversation. Subsequent messages
reopen the same task, including after restart; only explicit `/new` or `/close`
allows the next message to start another task. The open task receives committed
inbound comments live, with “Sent from iMessage” attribution on user bubbles.

See [iMessage Photon](connections/IMESSAGE-PHOTON.md) for the implementation
contract, setup, recovery, boundaries, and qualification status.

### Native task completion

For ordinary low-risk tasks, accept the current agent's structured `done` claim
subject to explicit workflow constraints. Missing independent evidence or a
`needs_review` label alone must not create a human approval. Require a concrete
reviewer decision for a new review request. Keep unfinished work with the agent,
with bounded continuation and visible recovery. Preserve explicit approvals,
current task ownership, cancellation, dependencies, and newer task state. See
`doc/architecture/native-status-arbitration.md` for finish feedback and the
provenance-checked cleanup of historical automatic completion reviews.

### In-app announcements

A versioned remote JSON manifest supplies one optional board announcement.
The instance validates/caches content, proxies its raster image, and stores
user-scoped dismissals. Closing or following an action dismisses the ID; copy
edits retain it. Writes are board-only, idempotent and transactionally audited
using an authorized company's context. Viewers may dismiss their own card.
This is an explicit exception to company-scoped business entities: the
preference follows one account across companies on the instance. A separate
instance-level registry retains validated publication IDs, allowing offline
dismissal retries after withdrawal while rejecting caller-invented IDs. It
stores no announcement content, account data or interaction events.
See [Announcements](ANNOUNCEMENTS.md) for API and publishing details.

### Keyboard shortcuts

Keyboard shortcuts are always enabled for every signed-in user. There is no
instance setting and no personal preference that turns them off.

### Persistent managed agent files (2026-09-28)

The Instructions Editor and agent execution share one current agent-owned
directory, scoped by company and agent. The configured instruction entry is one
file in this directory. Registered private copies synchronize supported files
across tasks and sessions, separately from task workspace persistence. Saves
require verified provider stop and current authorization, then synchronize changed
files using per-file last-sync-wins;
new content is not stored as revision history. Existing deployed revisions and
saved execution formats remain compatible during adoption. See
[Persistent agent files](agent-files.md).

Persistent-file storage limits are advisory for execution: a full folder cannot
pause the agent, fail its run, or prevent later runs. Show a warning on each run
while storage remains full, restore existing files so the agent can remove them,
and enforce the limits on saves. Cleanup clears the warning for future runs.

### Unsafe native workspace exports

An unsafe workspace link does not fail an accepted native task result. Retry
export automatically with confined entries only and keep archive confinement in
place. If the export remains unsafe, omit it and finish the saved result under
normal completion rules. Record diagnostics only in run logs; do not add a task
warning or manual repair action. This also applies to historical unsafe failures:
omit the already-rejected export, clear stale repair notices, and finalize the
accepted result without another provider turn, even when its old sandbox is
unavailable. Preserve current ownership and newer-work fences. See
`native-workspace-finalization-recovery.md`.

## GitHub-synced skill sources

- Discovery supports opt-in `Accept: application/x-ndjson` on the existing discovery
  endpoint. Progress events report connection/download/tree/package stages, checked skill
  counts, and the current package's file counts; candidate events contain metadata,
  never file contents. Only the final `complete` event makes the scan selectable.
  Interrupted streams discard partial results, and cancellation stops further
  provider reads. The default JSON API remains compatible. The import dialog uses
  reduced-motion-aware animations and shows indeterminate progress while saving
  complete packages, without inventing completion percentages.

- Sources and entries are company-scoped. Discovery and connection changes authorize
  the current caller. Automatic and manual source refresh use the stored setup person's
  connection and grant, revalidating their access and refreshing credentials on each
  check. Saved connection IDs do not independently grant library visibility. Agent
  setup derives the responsible person from the authenticated run identity.
- The import picker searches the deduplicated union of repositories from all connections
  the caller can access, automatically choosing an authorized connection. Adding accounts
  uses the standard GitHub setup in Apps and retains the import draft. Repository URLs
  use the default branch; `/tree/<branch>` URLs select a branch, including slash-containing
  names, without a separate branch or credential selector. Pasted URLs also prefer
  the caller's eligible GitHub connections, including for public repositories;
  anonymous access is used when no authorized connection succeeds. An explicitly
  saved connection must remain authorized. Repository identity still comes from
  the GitHub API; quota errors are distinct from access denials.
- Discover every `SKILL.md`, including hidden/deep directories. Resolve the tracking
  ref to an immutable commit once per operation through a shallow Git fetch. Read
  the complete local Git tree and blobs without checkout, archive transformations,
  or per-file API calls. Git's receiving/preparing percentages feed download progress.
  Git must be installed on the server. Downloads are bounded to 128 MiB and three
  minutes, with two simultaneous downloads and at most four cached/downloading
  snapshots. A ten-minute in-memory index of temporary repositories, scoped by
  company, caller, run, and grant, reuses a pinned snapshot for preview/import;
  authorization is checked before every reuse. No credentials are written to disk
  or inherited from host Git configuration. Cancellation terminates the Git process
  group and removes incomplete downloads. Symlinks and submodules are reported,
  never traversed; nested skill roots are independent package boundaries.
- Select packages as units, with included-file trees and bounded read-only previews.
  Nested packages have independent checkboxes; supporting files have no individual
  selection. Persist file manifests, explicit missing/out-of-package reference findings,
  and declared `compatibility` requirements with source entries. Preview reads reauthorize
  the current caller and audit the requested package at the scanned immutable commit;
  discovery and source metadata contain no file contents. Reference checks are advisory,
  do not establish complete runtime dependencies, and never expand package boundaries automatically.
- New UI imports use `packageMode: repository` to preserve supported repository files
  in one company-scoped immutable snapshot. Selected entrypoints become library skills;
  other skills remain supporting files. The root `paperclip.skills.json` may declare
  version 1, validated `skills` paths and `requirements` text. Invalid manifests fall
  back to discovery. The dialog shows every skill and containing folder, selects all
  discovered skills, and collapses package files. There is no import-mode chooser;
  existing directory-mode sources and API callers remain compatible.
  Unsupported links, oversized files and files rejected for unsafe execution or
  secret disclosure are omitted with persistent warnings. Malformed entrypoints
  stay selected with Needs setup warnings; usable selected skills still publish.
  Limits are 9,990 repository entries, 1 MiB per file and 61 MiB total. The dialog
  exposes included files and setup requirements without repair choices or another
  confirmation. Installed file views read saved repository bytes and resolve links
  from each instruction file's original directory.
- Each repository-backed version references its snapshot and original entrypoint path.
  Runtime materialization adds a discovery wrapper and preserves the original tree under
  `.paperclip-repository/`, including binaries, modes and credits. Original instructions
  are unchanged. `agents/openai.yaml` discovery policy is retained beside the wrapper.
  Existing adapters carry self-contained copies, so multiple entrypoints may duplicate
  runtime bytes. Shared-file changes version all selected skills; pinned runs remain
  on their snapshot. Importing does not install dependencies or configure host tools.
- Stage and audit complete packages before publishing. Scripts are allowed through
  the existing content audit and never run on import. Persist binary bytes and executable
  flags in immutable package snapshots (legacy entries default to UTF-8/non-executable).
  Compatible readers support inline and external inventories. PostgreSQL retains
  receipts, file mappings and exact Git restore recipes; the storage backend retains
  bytes. No package is persisted without a valid selected skill. Legacy conversion
  is automatic and bounded. Unused Git caches can expire and reacquire the recorded
  commit after current authorization and hash checks; authored/unproven legacy bytes
  remain durable. See [skill package storage](skill-package-storage.md).
- Paperclip ownership is `managed`, with a null source locator and an immutable
  current version. Content mutations prepare durable bytes before a short,
  authorization-checked compare-and-swap publication. Acknowledged changes do not
  depend on an installed web-server directory. Repository installations use the
  same committed-version read and execution boundary; linked-local sources are
  explicitly outside the empty-disk guarantee. Execution selections, including
  empty selections, persist before delivery; recovery reconstructs exact admitted
  digests and active/recovering pins prevent deletion. See
  [conversion and compatible upgrades](skill-ephemeral-web-servers.md).
- Refresh is serialized per source, checks saved selection revisions, and publishes
  valid skills plus per-entry outcomes with required activity records in one transaction.
  Failed packages retain prior versions; access/scan/download failures retain all content.
  Record attempted and successful refresh times separately.
- Match by repository identity and exact path. Preserve IDs, keys, assignments, folders,
  and history. New key collisions cannot overwrite unrelated skills. Only changed package
  bytes or executable modes create versions. Library reads, tests, and subsequent unpinned
  runs use immutable installed snapshots; pinned/active runs retain their versions.
- Runtime version directories are disposable caches. An hourly, bounded sweep may
  evict non-current copies unused for one hour, preserving active and unresolved
  execution pins. Selection, materialization, and pin persistence serialize with
  eviction across processes. Missing copies rebuild from immutable stored packages
  or legacy database bytes without upstream access. Warm preparation uses manifests
  and file identities, avoids repository-content SQL/object reads, and does not
  reconcile unrelated library entries for known selected repository skills. See [recoverable disk cleanup](recoverable-disk-cleanup.md)
  for rollout controls, legacy grace periods, and interrupted cleanup recovery.
- Manually selected sources retain reviewed selection, with new candidates checked by default and
  explicit folder exclusions retained. Upstream deletion keeps installed content with
  removed status; moves are removal plus discovery. Deselect retains content
  and assignments. Originals are read-only, with the existing independent fork workflow.
- Source disconnection requires a saved revision and an explicit copy/delete choice.
  Remove the source and all entries to allow a fresh repository import, including
  legacy disabled sources. Copy materializes complete local files in the caller's
  My Skills folder, retaining skill IDs, keys, versions, and agent assignments.
  Delete applies skills.remove to every linked skill (including deselected entries),
  rejects skills still used by agents, and removes skills and source atomically with
  the activity record. Copy applies skills.edit and skills.create to every linked
  skill; failed writes or audit persistence leave the source and imported skills intact.

- Adopt recognizable existing GitHub imports without provider calls or content changes;
  resolve missing repository IDs and full snapshots on successful refresh. Exclude bundled,
  catalog, local/project, skills.sh, and unsupported hosts. Existing GitHub import and update
  endpoints delegate to sources while retaining response shapes.
- GitHub.com project repository attachments enqueue durable skill-source import jobs in
  the project mutation transaction. Skill import completes asynchronously and cannot
  fail project creation. Configured refs use the existing project workspace precedence;
  absent refs track the default branch. Sources without skills remain tracked.
- Enabled sources check upstream every five minutes; unchanged commits avoid downloads.
  Manual Refresh uses the same serialized publication pipeline. Automatic updates may
  be paused independently of selection. Project sources select future additions unless
  excluded; existing manually imported sources retain their selections. Legacy projects
  adopt through an explicit company-scoped, project-authorized endpoint, never a GET.
- Repository size fallback first retains skill folders and transitively referenced
  repository files within the existing file/byte limits, preserving original paths.
  If that set is still too large, bounded skill folders remain importable. Missing
  references are advisory and do not invalidate otherwise valid selected skills.
  Web routes and inline Markdown examples are not package dependencies. Preserve
  installed versions if fallback would omit their previously installed shared files.
  Project sources retry complete packaging; selections and exclusions remain unchanged.
  Refresh reinspects cached dependency-rejection errors once even at an unchanged
  upstream commit. Content validation and company/project access remain enforced.
- Unattended refresh stores setup identity and connection/grant identifiers, never token
  values. Current membership, connection authorization and skill policy are revalidated.
  Unrecoverable legacy setup identities require explicit connection repair. Retries are
  bounded and backed off; leases survive restarts and shutdown cancels owned downloads.
- Project-derived skill visibility is the union of current originating project audiences.
  Core uses project authorization, including agent/responsible-user intersection, for
  discovery, reads, mutations, files, versions, tests and runtime delivery. Unauthorized
  IDs return not found. Company imports retain their existing visibility. Forks preserve
  project provenance. Unsupported public publication or portable export is rejected.
- Detachment retains installed content and project access provenance while stopping that
  project's tracking. Ref replacement never rewrites existing references. An orphaned
  project source remains restricted after its last originating project is deleted.
- Executions resolve unpinned references from local immutable versions, persist the
  resolved inventory, and reuse it on resume after rechecking access. Explicit unavailable
  references fail actionably rather than silently omitting instructions. Background
  GitHub checks never delay execution. Existing version pins remain supported.
- Upstream editing, push webhooks, commit/PR creation and advanced reference pin UI
  remain outside this release.

## Public assistant connection (opt-in)

The user-authorized MCP surface connects assistants to an explicitly selected
company as the consenting person. It exposes first-party task reads, additive
task creation and comments, durable documents and approval links. It reuses
existing domain authorization and scheduling; OAuth does not grant agent
identity, native run ownership, approval decisions or third-party credentials.
See [Public MCP](public-mcp.md) for the implemented instance-side boundary,
configuration, plugin packages and outstanding hosted release gates. The
[delivery plan](plans/2026-09-30-paperclip-public-mcp-and-plugins.md) separates
external agent participation and granted third-party tools into later releases.

The experimental OpenAI Dot Runner provider uses a separate `/mcp/runner`
agent OAuth resource. It reuses the public gateway's browser/device consent,
client metadata verification and signed event delivery, but requires one-use
agent pairing and normal run admission. Personal grants cannot authorize
Runner operations. See [OpenAI Dot Runner](openai-dot-runner.md) for the
self-hosted release boundary and remaining account qualification.

### Experimental AI connection routing

Opt-in plugin routers may represent a pool as an AI runtime binding. Core keeps
company and credential authorization, atomically records task/agent affinity and
a pool cursor, and persists concrete native recovery evidence. The full contract
is in [AI-CONNECTION-ROUTERS.md](connections/AI-CONNECTION-ROUTERS.md). Disabled
routing cannot allocate new tasks; already admitted native runs remain recoverable.

### Connection instructions

Connections can store optional, versioned agent instructions independently of
provider and transport. Catalog templates control editor visibility; saved
settings and runtime delivery also support connections without a template.
The server includes instructions only when the connection and at least one
action are available to the run's agent and responsible identity. An immutable
per-turn snapshot participates in session compatibility, so subsequent turns
remove stale instructions after edits or access revocation. See
[Connection instructions](connections/CONNECTION-INSTRUCTIONS.md) for contracts,
UI conventions, custom adapter integration, and initial memory templates.

### Remote Codex model compatibility

Fresh remote Codex Runner preparation can replace a model whose verified CLI
minimum exceeds the supported image CLI version. It selects a compatible older
model in the same class, then the stable Runner default, and saves that effective
model before checkpoint selection. A visible task warning and local run-log event
record the substitution. This does not change agent settings, rewrite admitted
executions, or bypass artifact, ownership, permission, and budget gates. See
[remote Codex compatibility](execution-semantics.md#remote-codex-model-compatibility).

### Native provider capacity retry

Committed, run-bound Codex `serverOverloaded` terminal failures display the model
capacity error directly and schedule at most two automatic retries, after one
and two minutes. Retries share the execution failure budget, retain task history,
and honor current ownership, review, governance, pause, dependency, budget, and
cleanup gates. Restart or duplicate finalization must not create another
successor. Permanent model/auth incompatibility and usage-limit exhaustion retain
their existing operator recovery requirements.

## Internal agent commentary

Audit → Commentary is a board-only page with agent/type filters, text search,
50-message pages and full-message dialogs. Filters, page offsets and selected
messages have shareable URLs. Read endpoints require company membership,
`commentary:view` and source-task visibility. All human company roles, including
viewers, receive this permission by default. An upgrade migration grants it to
existing active human members while preserving existing commentary grants.
Human invitation approval adds the commentary default when a saved grant list
omits it, including invitations created before the upgrade, and preserves explicit scopes.
The separate `audit:view_agent_actions` permission continues to govern agent-action
audit reads, detailed audit filters and CSV exports.

`agent_commentary` stores company-scoped, attributed complaints and suggestions
as free-form text in the instance database. Legacy agents use the default
`complain` and `suggestion-box` runtime skills; native runs use dedicated tools
in standard, ask, and planning modes. Submission never changes task disposition
or routes feedback externally. See [Agent commentary](agent-commentary.md) for
authentication, replay, document-sized limits, inspection, and deletion semantics.

## Company decision-model service

Company Settings → General can configure one shared API-key connection for optional internal decisions. V1 supports OpenAI Decisions and Jev through OpenRouter. Companies start unconfigured; background sponsorship defaults on when configured, while an explicit off setting persists. Human and agent calls retain current responsible-user, connection audience, resource, and agent installation checks. Only explicitly registered internal background features can use company sponsorship.

The internal service provides local-only availability and bounded, reauthorized execution. It records metadata-only invocation history and independent fractional service charges in the existing cost ledger, applying company and applicable agent/project budgets under the accounting lock. Unknown dispatch charges retain reservations until audited resolution. Settings/testing require connection management permission; history uses existing cost visibility. See [decision-models.md](decision-models.md) for the contract, supported models, accounting, privacy, and endpoints.


### Task workspace ownership (2026-10-09)

### Filesystem access boundary (2026-10-20)

Filesystem isolation belongs to the OS, execution environment, and storage layout.
Paperclip authorizes the current task/run, company, explicitly selected configuration,
execution policy, and repository credentials. It does not infer file permissions from
other tasks or agents that previously used the same directory, overlapping roots,
symlink aliases, or shared Git storage. Existing files under an authorized task root
may be read subject to OS access and API path containment.

Private task records, comments, attachments, run logs, full workspace metadata, and
operation logs retain their app authorization. Workspace `_issuePrivacySources` and
operation privacy metadata protect app-record disclosure; they do not grant or deny
filesystem execution or task-bound file browsing. Current trust and sandbox policy,
publication receipts, binding checks, and lifecycle locks remain authoritative.

A task's organizational project and filesystem workspace are independent. New tasks that need a filesystem and have no selected/configured workspace get a company/task directory, not the agent home. Plain tasks need neither Git nor a project. Existing bindings and admitted roots remain authoritative; changing project does not move files. Explicit workspace selections apply at a subsequent normal admission after prior execution and persistence obligations settle.

The remote default also uses a task-owned empty source for an authorized project
with no configured workspaces or explicit workspace policy. Its derived managed
folder is not an admitted source. Existing bindings, explicit source selections,
and required Git or folder settings do not become empty-source fallbacks.

Chat connection and destination settings may supply project/workspace defaults. Destination fields override connection fields; omitted values inherit and null clears the inherited choice. Resolve and authorize these defaults once for a new conversation, then retain the resulting task intent. Existing conversations do not change when settings change. Trust confinement still takes precedence.

Agents inspect/select workspaces and request contained repository preparation through ordinary authorized APIs. Repository preparation is idempotent and may require the next admission; it never claims a host-only clone is available in an already-running remote session. Simultaneous tasks may still explicitly share one physical local/SSH folder. Remote sharing requires actual placement and coherent persistence capability.

See [the layer architecture](plans/2026-10-09-task-workspaces.md) for resolution rules, module ownership, persistence versions, rollout, and verification.

### Experimental native remote workspace authority (2026-10-30)

The managed feature `remoteWorkspaceStorageEnabled` defaults on for Cloud and
self-hosted instances. New native Paperclip Runner sandbox workspaces use remote
authority automatically when durable storage is configured and their fresh
source is supported. Existing host workspaces and configured local folders keep
their legacy path until explicitly imported. An explicit stored `false` disables
new enrollment; managed configuration can override the stored choice. External
PostgreSQL records workspace identity, location, writer epoch, and the committed
saved version; S3 holds encrypted portable snapshots. A stable deployment
encryption key is required. The webserver uses disposable transfer/restore
scratch instead of a durable task checkout. New workspaces without these
prerequisites retain the legacy path. The local, SSH, and plugin environment
drivers, legacy adapters, and Dot retain their existing behavior.

One writer owns a logical workspace. Preparation establishes a saved baseline;
finalization saves supported changes before settling persistence. A webserver
replacement reconnects to the existing allocation. A committed saved version can
restore elsewhere without the old sandbox or Git remote, including supported
dirty Git state and unpushed commits. Changes after the last save still depend
on the live allocation; this release provides no periodic backup of those edits.
Failed saving retains the source and recovery obligation before destructive
cleanup. File browsing distinguishes live bytes from a saved copy and its time.
After a final save, older failed copies can expire when all their save attempts
have stopped. Cleanup retains copies whose upload completion is unknown. This
includes operations from older builds without save-attempt records. A final
save alone does not prove that an older upload has stopped.

V1 supports plain task folders, Git sources, and managed mutable repositories.
An authorized mentioned project's configured Git repositories become writable
copies inside the task workspace, under `.paperclip-repositories/`. The copies
retain their saved files, paths, refs and pins on subsequent turns. Preparation
rechecks the access and trust policy of each retained source project. This does
not grant permission to change a shared source folder or push to a repository.
Repositories attached on a later turn are acquired before they become part of
the next committed archive. Snapshot coverage is separate from the requested
source recipe. New copies honor `repoRef`, then `defaultRef`, then the remote's
default branch; an invalid ref cannot publish a partial secondary checkout.
It rejects explicitly read-only sources,
explicit concurrent shared writers, and custom cleanup/teardown commands on
remote close. Manual workspace runtime commands, jobs, and services are also
unsupported in V1 and must fail before local filesystem work. Agent tasks remain
the supported command path. Disabling new enrollment preserves existing authority
and recovery. An enrolled workspace whose persistence prerequisites are lost
must fail admission rather than fall back to a controller checkout.

A reference to an authorized project with no configured workspace source does
not attach a folder. It adds a resolution warning and preserves the task's
workspace. A configured cross-project local folder must be imported before remote
acquisition. `PAPERCLIP_MULTI_PROJECT_WORKSPACE_SYNC_REMOTE` gates configured
sources; a source-less project reference needs no folder and stays metadata-only
when that switch is off.

Task failure notices show the redacted workspace validation explanation when
preparation fails. Existing retry permissions and execution gates still apply.
This includes retained-folder access and trust denials. Low-trust project boundary
denials retain their separate project-access action.

An imported saved Git workspace can resume from its saved files after its old
local repository is removed. Local repository paths remain invalid for new
remote acquisition. Saves reject unfinished Git operations, including rebase,
cherry-pick, revert, merge, and bisect. The source files remain protected. Finish
or abort the Git operation before saving. V1 does not claim a complete saved
copy while these continuation records cannot be restored safely.

Saved-copy browsing restores and verifies the complete archive for each request.
Availability batches share one verified access per execution workspace within
the request and allow at most eight remote workspace accesses. Each path still
checks current authority. V1 has no extraction cache across requests. Large saved workspaces can therefore need
substantial transfer time and temporary disk space for each browse request.
Saved Files access admits at most two open extractions per process. It limits an
encrypted archive to 512 MiB, its manifest to 4 MiB, and extraction to 10,000
entries. It reserves at most 2 GiB of temporary space across those accesses and
checks free disk space with a 256 MiB margin. Capacity failures stop before an
object download. Cleanup releases capacity after it removes the owned files.
These limits apply to saved-copy file access. Agent workspace saves and restores
retain their existing archive limits.
Each managed repository preparation also saves a complete workspace archive.
These saves preserve each preparation boundary; V1 does not combine them or use
incremental uploads.

Snapshot retention removes all stored object versions and delete markers before
it records deletion. S3 credentials need `s3:ListBucketVersions` and
`s3:DeleteObjectVersion`, in addition to normal object access. S3-compatible
endpoints must support object-version listing. Permission errors
and object locks retain the cleanup obligation for retry. Other storage deletes
keep their existing behavior unless they explicitly request all versions.

Ordinary sandbox Runner tasks retain the existing API upload restriction:
`call_api` cannot read a workspace file through `files[].path`. Use
`register_deliverable` to register the file, then pass its `artifactId` to
`call_api`. Plugin task providers keep their existing file-read capability.

This feature does not remove the instance volume or qualify HTTP traffic drain,
active provider handoff, or other instance data paths. See
[setup/import](DEVELOPING.md#experimental-native-remote-workspace-storage) and the
[snapshot storage contract](DATABASE.md#experimental-remote-workspace-snapshots).

## Company fast-response service

Companies may configure an optional shared API connection and model for short acknowledgements of accepted human turns. Fast responses use direct SDK inference alongside normal agent work, with a three-second admission deadline, bounded prompts/output, current authorization and independent `fast_response` accounting. They are server-marked platform receipts attributed to the agent, never completion, interaction or recovery evidence. Company-sponsored unlinked external senders are explicit; linked-user permission denials are never bypassed. See [fast-responses.md](fast-responses.md) for provider, delivery, history and endpoint contracts.

Project-derived source removal retains dynamic project access for kept editable
copies and forks. A removed source is absent from Sources and cannot refresh;
ordinary repository attachment does not restart it. Explicit project adoption can
restart tracking without widening the retained content’s access.

Codex execution homes are scoped to the agent’s authorized skill inventory,
including its immutable source versions and an empty inventory. Revocation and
version changes select a separate home and session store while retaining the
selected model account’s credential source. Repository skill auto-update trusts
its upstream authors; operators can pause updates to review changes manually.

### Task collection creation visibility (2026-10-13)

The task Filters menu also offers **Routine tasks**. It selects tasks with
`originKind=routine_execution`, including manually triggered routine runs, even
when other automatic tasks are hidden. The routines list's **View all tasks**
link opens `/issues?view=all&originKind=routine_execution&sortField=created&sortDir=desc` with that checkbox
selected. The URL retains the selection across reloads and task navigation.
Sort controls save `sortField` and `sortDir` in the URL. URL sorting overrides
saved collection sorting, and the routines link opens newest-created tasks first.
Shared sort links retain their order across task interfaces. Workflow sorting
requests the existing authorized dependency-edge projection. Search and board
queries keep their existing server order. Blocked-attention lists reject
`sortField=created` with `422` because they use their own activity order.
Search and pagination apply the routine origin filter on the server. Creation-time
sorting also runs before pagination, with task ID as a stable tie-breaker.

Tasks and project collections default to hiding agent/system-created tasks and
provide a saved **Show agent-created tasks** filter. Classify creation using
creator identity and origin; assignee/responsible users do not imply human
authorship. Routine executions remain automated even when manually triggered.
Creator-less ordinary tasks are system-created. All chat-channel tasks count as
bot-created for this filter, including human-initiated inbound conversations.
Human ordinary and onboarding tasks remain visible. Apply collection creation filters before search limits and
pagination, and retrieve hierarchy context separately under existing access checks.
Context does not count as independent results or board cards. Bounded context
reads retain loaded rows while users reveal more of the tree.

Mine, unread counts, badges, and task toasts use the same personal participation
rules. Automatic creator attribution, synchronized provider comments, manual routine
runs, responsibility, and read-only activity do not admit automatic work. Human
assignment, direct board/API participation, and open addressed requests still qualify.
Only current requests on open tasks qualify. Historical questions remain answerable
without adding tasks to Mine. A request stays unread until the person reads or
replies; automatic task updates do not mark requests as read.
Existing archive behavior and access checks remain in force. Inbox discovery/Blocked preserve
participated automation and hide unrelated automation by default. Agent profile
history, routine history, and task-detail subtasks remain complete. API consumers
that omit the optional creation filter retain their existing list behavior.

Project-derived editable forks retain the project audience present when created.
Later repository attachments do not grant access to those edits. Re-adopting a
removed source uses a separate active tracking identity; retained copies keep
their original provenance. Project membership and visibility remain dynamic.

Automatic skill checks compare tree identity as well as commit identity, so
empty commits do not download or rescan content. Automatic scan work uses a
durable per-source 512 MiB allowance with 512 MiB/hour refill; installed versions
remain usable when it is temporarily limited, and authorized manual Refresh
remains available. Initial imports authorize skills.import before provider work.
At most 20 jobs per project and 100 per company enter the active initial queue;
additional repository bindings remain durable and are admitted automatically
when capacity frees. Project workspace create/update/delete use the existing
workspace-write authorization evaluator. Policy-denied initial jobs await explicit
adoption/repair rather than repeatedly scanning.

Agent-created project sources may reuse only the GitHub connection and grant
already authorized in the persisted active run identity. The responsible person
is recorded for attribution; that identity alone does not permit searching other
personal connections. Without a selected run grant, Sources requires an explicit
human connection repair before background import or update.

Automatic initial repository imports reserve durable company work credits before
provider reads: 512 MiB capacity, refilling 512 MiB per hour, with a 128 MiB
reservation per attempt. Failed downloads and package fallback keep the full
reservation. Successfully linked small imports refund unused measured work.
Completed bindings do not reset company credits; waiting jobs retry on refill.
The company_skill_import_budgets table stores no credentials or source contents.

### Retired Pipelines experiment (2026-10-19)

Pipelines, its review queue and learnings, stage automation, REST API, CLI commands,
and experimental setting are removed. Existing database tables and records remain
for data preservation; there is no migration that drops or rewrites them. The
independent Cases and Routines features remain available.

Company-managed [Prompt Injection Prevention](prompt-injection-prevention.md)
optionally classifies existing tool-result boundaries through a shared OpenRouter
connection. Settings → Connections is permanent; valid model verdicts take
precedence and dependency failures use the original built-in detector.


### Personal workspace preference

Tasks defaults to All tasks when the viewer has no saved task view. Explicit
view URLs and existing saved task views retain precedence.
Task tables default to Last updated descending without an active sort header;
an explicit column sort selects the header and shows its direction.

Coordinator is the standard workspace for every person. It is not an experiment.
Settings → Experimental offers **Classic workspace**, a personal opt-in that
defaults off. Existing Coordinator experiment values, including historical off
values, do not opt anyone into Classic. The choice is saved per user across
companies on an instance in `user_workspace_preferences.classic_workspace_enabled`;
it is not an instance feature or a company capability. Turning Classic off returns
to Coordinator without modifying canonical tasks, agents, artifacts, permissions,
or runs. Local-trusted development uses the existing shared `local-board` identity,
explicitly identified in Settings. Anonymous and agent actors cannot read or update
this personal choice.

`GET /api/workspace-preferences/me` reads only the caller's choice. For client
compatibility, `coordinatorWorkspaceEnabled` reports the inverse of the Classic
opt-in. The old stored Coordinator column is retained but no longer selects the
workspace. `PUT /api/companies/{companyId}/workspace-preferences/me` saves the
Classic choice through that same inverse property with authorized company audit
context; active viewers may update their own presentation. The preference and
sparse audit event commit atomically. Client caches are keyed by human identity,
and switching waits for successful persistence; unavailable preferences use the
standard Coordinator workspace. This preference does not replace
`enableClassicTaskInterface`.

## Agent connection administration (2026-10-13)

Standard agents can configure connections through the same domain APIs used by the app, bounded by their grants and their responsible user's current authority. Fresh standard agents for default Operators can manage app/tool connections, chat/email channels, AI accounts and pools, profiles and gateways without additional grants. Existing grants are not backfilled; explicit restrictions persist. Gateway administration retains the responsible human's administrative permission and does not grant agents blanket `tools:admin`.

The agent performs authorized setup, reuses saved accounts and drafts, and hands off only required human authentication, consent, credential entry or identity confirmation. Saved handoffs resume through existing task continuation after current authority is rechecked. Management, tool execution and approval remain separate. Private accounts, host commands and stored credentials retain their boundaries; agent-issued gateway clients preserve issuer and responsible-user restrictions at use time.

Authorized policy administration includes user-requested changes that loosen the acting agent’s own tool controls. These writes remain bounded by management grants, resource scope and the responsible user’s current authority; they do not need an additional approval solely because the agent is a target. Subsequent tool calls obey the resulting policy. Agents cannot approve their own governed action requests or edit their own principal permission grants.

The implementation, operation inventory, permission matrix and fixture qualification are recorded in [Agent API parity for connection configuration](plans/2026-10-13-connection-api-parity.md). Provider fixtures establish API behavior; they do not constitute live provider setup or an empirical agent-success claim.
