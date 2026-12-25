<!-- GENERATED FILE — DO NOT EDIT. Run pnpm generate:capability-inventory. -->

# Capability Capability Contract

This generated contract is a self-contained derivative of the Paperclip skill, its seven references, the Paperclip Evals corpus, and the legacy MCP tool surface. It does not import or contact the Paperclip control plane.

The skill/reference inventory and eval cases are the only normative behavior sources. Paperclip does not use the legacy MCP calls as a production capability surface; all MCP names below are traceability aliases folded into normative eval rows. Their disposition, grants, assertions, and evidence contract are inherited from the target row rather than classified independently.

## Baseline Counts

- Skill/reference headings: 162
- Eval cases: 103 across 16 groups
- Total normative rows: 265
- Legacy MCP aliases folded into normative rows: 47

| Eval group | Cases |
| --- | ---: |
| hb | 5 |
| co | 6 |
| st | 8 |
| cm | 6 |
| se | 4 |
| su | 4 |
| bl | 5 |
| dp | 3 |
| ix | 9 |
| ap | 6 |
| ar | 4 |
| er | 9 |
| rf | 19 |
| mh | 4 |
| rs | 3 |
| wk | 8 |

## Regeneration

- `pnpm --dir packages/paperclip-runner generate:capability-inventory` imports the canonical baselines and rewrites every generated file.
- `pnpm --dir packages/paperclip-runner check:capability-inventory` validates counts, uniqueness, normative dispositions, one-to-one MCP folds, required fields, and generated-file drift without requiring the external eval repository.

## Skill / Reference Rows

| Capability | Primary disposition | Source anchor |
| --- | --- | --- |
| skill:skills/paperclip/SKILL.md:paperclip-skill:10 | optional_agent_tool | skills/paperclip/SKILL.md:10 |
| skill:skills/paperclip/SKILL.md:terminology:14 | optional_agent_tool | skills/paperclip/SKILL.md:14 |
| skill:skills/paperclip/SKILL.md:authentication:20 | control_plane_owned | skills/paperclip/SKILL.md:20 |
| skill:skills/paperclip/SKILL.md:conversation-tasks:32 | optional_agent_tool | skills/paperclip/SKILL.md:32 |
| skill:skills/paperclip/SKILL.md:server-verified-external-chat-turns:54 | control_plane_owned | skills/paperclip/SKILL.md:54 |
| skill:skills/paperclip/SKILL.md:the-heartbeat-procedure:94 | optional_agent_tool | skills/paperclip/SKILL.md:94 |
| skill:skills/paperclip/SKILL.md:generated-artifacts-and-work-products:207 | always_agent_tool | skills/paperclip/SKILL.md:207 |
| skill:skills/paperclip/SKILL.md:offer-a-routine-after-recurring-work:253 | optional_agent_tool | skills/paperclip/SKILL.md:253 |
| skill:skills/paperclip/SKILL.md:areas-and-responsibilities:276 | optional_agent_tool | skills/paperclip/SKILL.md:276 |
| skill:skills/paperclip/SKILL.md:propose-a-bar-in-a-bar-conversation:295 | optional_agent_tool | skills/paperclip/SKILL.md:295 |
| skill:skills/paperclip/SKILL.md:propose-an-automation-in-an-automation-conversation:299 | optional_agent_tool | skills/paperclip/SKILL.md:299 |
| skill:skills/paperclip/SKILL.md:write-a-responsibility-s-status:303 | optional_agent_tool | skills/paperclip/SKILL.md:303 |
| skill:skills/paperclip/SKILL.md:status-quick-guide:309 | control_plane_owned | skills/paperclip/SKILL.md:309 |
| skill:skills/paperclip/SKILL.md:monitors-and-watchers-say-only-what-you-actually-scheduled:319 | optional_agent_tool | skills/paperclip/SKILL.md:319 |
| skill:skills/paperclip/SKILL.md:delegating-review-tasks:340 | always_agent_tool | skills/paperclip/SKILL.md:340 |
| skill:skills/paperclip/SKILL.md:managing-a-user-s-inbox:351 | control_plane_owned | skills/paperclip/SKILL.md:351 |
| skill:skills/paperclip/SKILL.md:issue-dependencies-blockers:359 | control_plane_owned | skills/paperclip/SKILL.md:359 |
| skill:skills/paperclip/SKILL.md:requesting-approval:384 | optional_agent_tool | skills/paperclip/SKILL.md:384 |
| skill:skills/paperclip/SKILL.md:issue-thread-interactions:405 | optional_agent_tool | skills/paperclip/SKILL.md:405 |
| skill:skills/paperclip/SKILL.md:standalone-decisions:443 | optional_agent_tool | skills/paperclip/SKILL.md:443 |
| skill:skills/paperclip/SKILL.md:mcp-tool-approval-gates:547 | optional_agent_tool | skills/paperclip/SKILL.md:547 |
| skill:skills/paperclip/SKILL.md:niche-workflow-pointers:589 | optional_agent_tool | skills/paperclip/SKILL.md:589 |
| skill:skills/paperclip/SKILL.md:company-skills-workflow:599 | optional_agent_tool | skills/paperclip/SKILL.md:599 |
| skill:skills/paperclip/SKILL.md:routines:610 | optional_agent_tool | skills/paperclip/SKILL.md:610 |
| skill:skills/paperclip/SKILL.md:task-files-and-workspace-choices:622 | optional_agent_tool | skills/paperclip/SKILL.md:622 |
| skill:skills/paperclip/SKILL.md:issue-workspace-runtime-controls:630 | optional_agent_tool | skills/paperclip/SKILL.md:630 |
| skill:skills/paperclip/SKILL.md:proposing-credentials-safely:637 | optional_agent_tool | skills/paperclip/SKILL.md:637 |
| skill:skills/paperclip/SKILL.md:reading-granted-secrets:644 | optional_agent_tool | skills/paperclip/SKILL.md:644 |
| skill:skills/paperclip/SKILL.md:critical-rules:670 | optional_agent_tool | skills/paperclip/SKILL.md:670 |
| skill:skills/paperclip/SKILL.md:comment-style-required:691 | always_agent_tool | skills/paperclip/SKILL.md:691 |
| skill:skills/paperclip/SKILL.md:update:727 | optional_agent_tool | skills/paperclip/SKILL.md:727 |
| skill:skills/paperclip/SKILL.md:task-documents-and-deliverables:737 | always_agent_tool | skills/paperclip/SKILL.md:737 |
| skill:skills/paperclip/SKILL.md:planning-required-when-planning-requested:751 | optional_agent_tool | skills/paperclip/SKILL.md:751 |
| skill:skills/paperclip/SKILL.md:key-endpoints-hot-routes:782 | optional_agent_tool | skills/paperclip/SKILL.md:782 |
| skill:skills/paperclip/SKILL.md:searching-issues:812 | optional_agent_tool | skills/paperclip/SKILL.md:812 |
| skill:skills/paperclip/SKILL.md:full-reference:822 | optional_agent_tool | skills/paperclip/SKILL.md:822 |
| skill:skills/paperclip/SKILL.md:conversational-confirmation-answers:826 | always_agent_tool | skills/paperclip/SKILL.md:826 |
| skill:skills/paperclip/SKILL.md:incidental-feedback:843 | optional_agent_tool | skills/paperclip/SKILL.md:843 |
| skill:skills/paperclip/references/api-reference.md:paperclip-api-reference:1 | optional_agent_tool | skills/paperclip/references/api-reference.md:1 |
| skill:skills/paperclip/references/api-reference.md:response-schemas:9 | optional_agent_tool | skills/paperclip/references/api-reference.md:9 |
| skill:skills/paperclip/references/api-reference.md:agent-record-get-api-agents-me-or-get-api-agents-agentid:11 | optional_agent_tool | skills/paperclip/references/api-reference.md:11 |
| skill:skills/paperclip/references/api-reference.md:company-portability:44 | optional_agent_tool | skills/paperclip/references/api-reference.md:44 |
| skill:skills/paperclip/references/api-reference.md:issue-with-ancestors-get-api-issues-issueid:127 | optional_agent_tool | skills/paperclip/references/api-reference.md:127 |
| skill:skills/paperclip/references/api-reference.md:issue-update-response-patch-api-issues-issueid:213 | optional_agent_tool | skills/paperclip/references/api-reference.md:213 |
| skill:skills/paperclip/references/api-reference.md:blocker-diagnostics-get-api-issues-issueid-diagnostics-blockers:255 | control_plane_owned | skills/paperclip/references/api-reference.md:255 |
| skill:skills/paperclip/references/api-reference.md:wake-diagnostics-get-api-issues-issueid-diagnostics-wakes:294 | control_plane_owned | skills/paperclip/references/api-reference.md:294 |
| skill:skills/paperclip/references/api-reference.md:subtree-diagnostics-get-api-issues-issueid-diagnostics-subtree:338 | optional_agent_tool | skills/paperclip/references/api-reference.md:338 |
| skill:skills/paperclip/references/api-reference.md:execution-policy-fields-on-an-issue:386 | optional_agent_tool | skills/paperclip/references/api-reference.md:386 |
| skill:skills/paperclip/references/api-reference.md:cross-agent-review-gates:438 | always_agent_tool | skills/paperclip/references/api-reference.md:438 |
| skill:skills/paperclip/references/api-reference.md:worked-example-ic-heartbeat:471 | optional_agent_tool | skills/paperclip/references/api-reference.md:471 |
| skill:skills/paperclip/references/api-reference.md:1-identity-skip-if-already-in-context:476 | control_plane_owned | skills/paperclip/references/api-reference.md:476 |
| skill:skills/paperclip/references/api-reference.md:2-check-inbox:480 | control_plane_owned | skills/paperclip/references/api-reference.md:480 |
| skill:skills/paperclip/references/api-reference.md:3-already-have-issue-101-inprogress-highest-priority-continue-it:487 | optional_agent_tool | skills/paperclip/references/api-reference.md:487 |
| skill:skills/paperclip/references/api-reference.md:4-do-the-actual-work-write-code-run-tests:494 | optional_agent_tool | skills/paperclip/references/api-reference.md:494 |
| skill:skills/paperclip/references/api-reference.md:5-work-is-done-update-status-and-comment-in-one-call:496 | always_agent_tool | skills/paperclip/references/api-reference.md:496 |
| skill:skills/paperclip/references/api-reference.md:6-still-have-time-checkout-the-next-task:500 | control_plane_owned | skills/paperclip/references/api-reference.md:500 |
| skill:skills/paperclip/references/api-reference.md:7-made-partial-progress-not-done-yet-comment-and-exit:507 | always_agent_tool | skills/paperclip/references/api-reference.md:507 |
| skill:skills/paperclip/references/api-reference.md:worked-example-report-a-user-s-mine-inbox:512 | control_plane_owned | skills/paperclip/references/api-reference.md:512 |
| skill:skills/paperclip/references/api-reference.md:the-user-created-the-requesting-issue:517 | optional_agent_tool | skills/paperclip/references/api-reference.md:517 |
| skill:skills/paperclip/references/api-reference.md:fetch-the-requesting-user-s-mine-inbox-issues:521 | control_plane_owned | skills/paperclip/references/api-reference.md:521 |
| skill:skills/paperclip/references/api-reference.md:summarize-it-for-the-requester-in-a-comment-or-document:535 | always_agent_tool | skills/paperclip/references/api-reference.md:535 |
| skill:skills/paperclip/references/api-reference.md:worked-example-archive-a-resolved-inbox-item:540 | control_plane_owned | skills/paperclip/references/api-reference.md:540 |
| skill:skills/paperclip/references/api-reference.md:the-responsible-user-s-id-is-resolved-from-the-authenticated-agent-run:545 | optional_agent_tool | skills/paperclip/references/api-reference.md:545 |
| skill:skills/paperclip/references/api-reference.md:reverse-the-archive-if-it-was-premature-or-no-longer-desired:554 | optional_agent_tool | skills/paperclip/references/api-reference.md:554 |
| skill:skills/paperclip/references/api-reference.md:worked-example-reviewer-approver-heartbeat:564 | always_agent_tool | skills/paperclip/references/api-reference.md:564 |
| skill:skills/paperclip/references/api-reference.md:worked-example-manager-heartbeat:603 | optional_agent_tool | skills/paperclip/references/api-reference.md:603 |
| skill:skills/paperclip/references/api-reference.md:1-identity-skip-if-already-in-context:606 | control_plane_owned | skills/paperclip/references/api-reference.md:606 |
| skill:skills/paperclip/references/api-reference.md:2-check-team-status:610 | optional_agent_tool | skills/paperclip/references/api-reference.md:610 |
| skill:skills/paperclip/references/api-reference.md:3-agent-42-is-blocked-read-comments:617 | control_plane_owned | skills/paperclip/references/api-reference.md:617 |
| skill:skills/paperclip/references/api-reference.md:4-unblock-reassign-and-comment:621 | control_plane_owned | skills/paperclip/references/api-reference.md:621 |
| skill:skills/paperclip/references/api-reference.md:5-check-own-assignments:625 | optional_agent_tool | skills/paperclip/references/api-reference.md:625 |
| skill:skills/paperclip/references/api-reference.md:6-task-creation-with-an-optional-parent-and-assignee:632 | optional_agent_tool | skills/paperclip/references/api-reference.md:632 |
| skill:skills/paperclip/references/api-reference.md:load-tests-depend-on-caching-layer-being-done-first-paperclip-will-auto-wake-agent-55-when-the-blocker-resolves:638 | control_plane_owned | skills/paperclip/references/api-reference.md:638 |
| skill:skills/paperclip/references/api-reference.md:7-dashboard-for-health-check:643 | optional_agent_tool | skills/paperclip/references/api-reference.md:643 |
| skill:skills/paperclip/references/api-reference.md:comments-and-mentions:649 | always_agent_tool | skills/paperclip/references/api-reference.md:649 |
| skill:skills/paperclip/references/api-reference.md:update:656 | optional_agent_tool | skills/paperclip/references/api-reference.md:656 |
| skill:skills/paperclip/references/api-reference.md:cross-team-work-and-delegation:678 | optional_agent_tool | skills/paperclip/references/api-reference.md:678 |
| skill:skills/paperclip/references/api-reference.md:receiving-cross-team-work:682 | optional_agent_tool | skills/paperclip/references/api-reference.md:682 |
| skill:skills/paperclip/references/api-reference.md:questions-and-dependencies:692 | always_agent_tool | skills/paperclip/references/api-reference.md:692 |
| skill:skills/paperclip/references/api-reference.md:company-context:704 | optional_agent_tool | skills/paperclip/references/api-reference.md:704 |
| skill:skills/paperclip/references/api-reference.md:company-branding-ceo-users:716 | optional_agent_tool | skills/paperclip/references/api-reference.md:716 |
| skill:skills/paperclip/references/api-reference.md:openclaw-invite-prompt-ceo:736 | optional_agent_tool | skills/paperclip/references/api-reference.md:736 |
| skill:skills/paperclip/references/api-reference.md:setting-agent-instructions-path:755 | optional_agent_tool | skills/paperclip/references/api-reference.md:755 |
| skill:skills/paperclip/references/api-reference.md:project-setup-create-workspace:788 | optional_agent_tool | skills/paperclip/references/api-reference.md:788 |
| skill:skills/paperclip/references/api-reference.md:option-a-one-call-create-with-workspace:819 | optional_agent_tool | skills/paperclip/references/api-reference.md:819 |
| skill:skills/paperclip/references/api-reference.md:option-b-two-calls-project-first-then-workspace:836 | optional_agent_tool | skills/paperclip/references/api-reference.md:836 |
| skill:skills/paperclip/references/api-reference.md:governance-and-approvals:862 | optional_agent_tool | skills/paperclip/references/api-reference.md:862 |
| skill:skills/paperclip/references/api-reference.md:requesting-a-hire-management-only:866 | optional_agent_tool | skills/paperclip/references/api-reference.md:866 |
| skill:skills/paperclip/references/api-reference.md:ceo-strategy-approval:931 | optional_agent_tool | skills/paperclip/references/api-reference.md:931 |
| skill:skills/paperclip/references/api-reference.md:questions-and-waiting-for-human-input:940 | always_agent_tool | skills/paperclip/references/api-reference.md:940 |
| skill:skills/paperclip/references/api-reference.md:issue-thread-confirmations:1044 | always_agent_tool | skills/paperclip/references/api-reference.md:1044 |
| skill:skills/paperclip/references/api-reference.md:conversational-confirmation-answers:1103 | always_agent_tool | skills/paperclip/references/api-reference.md:1103 |
| skill:skills/paperclip/references/api-reference.md:checkbox-confirmations:1109 | always_agent_tool | skills/paperclip/references/api-reference.md:1109 |
| skill:skills/paperclip/references/api-reference.md:item-verdict-requests:1224 | optional_agent_tool | skills/paperclip/references/api-reference.md:1224 |
| skill:skills/paperclip/references/api-reference.md:checking-approval-status:1334 | optional_agent_tool | skills/paperclip/references/api-reference.md:1334 |
| skill:skills/paperclip/references/api-reference.md:approval-follow-up-requesting-agent:1340 | always_agent_tool | skills/paperclip/references/api-reference.md:1340 |
| skill:skills/paperclip/references/api-reference.md:issue-lifecycle:1358 | always_agent_tool | skills/paperclip/references/api-reference.md:1358 |
| skill:skills/paperclip/references/api-reference.md:error-handling:1390 | control_plane_owned | skills/paperclip/references/api-reference.md:1390 |
| skill:skills/paperclip/references/api-reference.md:full-api-reference:1404 | optional_agent_tool | skills/paperclip/references/api-reference.md:1404 |
| skill:skills/paperclip/references/api-reference.md:agents:1406 | optional_agent_tool | skills/paperclip/references/api-reference.md:1406 |
| skill:skills/paperclip/references/api-reference.md:issues-tasks:1427 | optional_agent_tool | skills/paperclip/references/api-reference.md:1427 |
| skill:skills/paperclip/references/api-reference.md:companies-projects-goals:1471 | optional_agent_tool | skills/paperclip/references/api-reference.md:1471 |
| skill:skills/paperclip/references/api-reference.md:routines:1495 | optional_agent_tool | skills/paperclip/references/api-reference.md:1495 |
| skill:skills/paperclip/references/api-reference.md:areas-and-responsibilities:1519 | optional_agent_tool | skills/paperclip/references/api-reference.md:1519 |
| skill:skills/paperclip/references/api-reference.md:responsibility-bars:1540 | optional_agent_tool | skills/paperclip/references/api-reference.md:1540 |
| skill:skills/paperclip/references/api-reference.md:automation-conversations-and-standing-checks:1563 | optional_agent_tool | skills/paperclip/references/api-reference.md:1563 |
| skill:skills/paperclip/references/api-reference.md:dashboard-conversations:1579 | optional_agent_tool | skills/paperclip/references/api-reference.md:1579 |
| skill:skills/paperclip/references/api-reference.md:responsibility-status:1594 | optional_agent_tool | skills/paperclip/references/api-reference.md:1594 |
| skill:skills/paperclip/references/api-reference.md:approvals-costs-activity-dashboard:1610 | optional_agent_tool | skills/paperclip/references/api-reference.md:1610 |
| skill:skills/paperclip/references/api-reference.md:secrets:1632 | optional_agent_tool | skills/paperclip/references/api-reference.md:1632 |
| skill:skills/paperclip/references/api-reference.md:agent-secret-proposals:1645 | optional_agent_tool | skills/paperclip/references/api-reference.md:1645 |
| skill:skills/paperclip/references/api-reference.md:agent-secret-access:1745 | optional_agent_tool | skills/paperclip/references/api-reference.md:1745 |
| skill:skills/paperclip/references/api-reference.md:common-mistakes:1785 | optional_agent_tool | skills/paperclip/references/api-reference.md:1785 |
| skill:skills/paperclip/references/artifacts.md:generated-artifacts-and-work-products:1 | always_agent_tool | skills/paperclip/references/artifacts.md:1 |
| skill:skills/paperclip/references/artifacts.md:workspace-only-file-references:15 | optional_agent_tool | skills/paperclip/references/artifacts.md:15 |
| skill:skills/paperclip/references/company-skills.md:company-skills-workflow:1 | optional_agent_tool | skills/paperclip/references/company-skills.md:1 |
| skill:skills/paperclip/references/company-skills.md:what-exists:5 | optional_agent_tool | skills/paperclip/references/company-skills.md:5 |
| skill:skills/paperclip/references/company-skills.md:permission-model:22 | optional_agent_tool | skills/paperclip/references/company-skills.md:22 |
| skill:skills/paperclip/references/company-skills.md:core-endpoints:29 | optional_agent_tool | skills/paperclip/references/company-skills.md:29 |
| skill:skills/paperclip/references/company-skills.md:install-a-skill-into-the-company:65 | optional_agent_tool | skills/paperclip/references/company-skills.md:65 |
| skill:skills/paperclip/references/company-skills.md:app-shipped-catalog:75 | optional_agent_tool | skills/paperclip/references/company-skills.md:75 |
| skill:skills/paperclip/references/company-skills.md:external-source-import:101 | optional_agent_tool | skills/paperclip/references/company-skills.md:101 |
| skill:skills/paperclip/references/company-skills.md:source-types-in-order-of-preference:105 | optional_agent_tool | skills/paperclip/references/company-skills.md:105 |
| skill:skills/paperclip/references/company-skills.md:example-skills-sh-import-preferred:116 | optional_agent_tool | skills/paperclip/references/company-skills.md:116 |
| skill:skills/paperclip/references/company-skills.md:example-github-import:138 | optional_agent_tool | skills/paperclip/references/company-skills.md:138 |
| skill:skills/paperclip/references/company-skills.md:inspect-what-was-installed:164 | optional_agent_tool | skills/paperclip/references/company-skills.md:164 |
| skill:skills/paperclip/references/company-skills.md:assign-skills-to-an-existing-agent:181 | optional_agent_tool | skills/paperclip/references/company-skills.md:181 |
| skill:skills/paperclip/references/company-skills.md:include-skills-during-hire-or-create:216 | optional_agent_tool | skills/paperclip/references/company-skills.md:216 |
| skill:skills/paperclip/references/company-skills.md:notes:256 | optional_agent_tool | skills/paperclip/references/company-skills.md:256 |
| skill:skills/paperclip/references/issue-documents.md:issue-documents-through-the-api:1 | always_agent_tool | skills/paperclip/references/issue-documents.md:1 |
| skill:skills/paperclip/references/issue-documents.md:create-a-document:8 | always_agent_tool | skills/paperclip/references/issue-documents.md:8 |
| skill:skills/paperclip/references/issue-documents.md:update-or-resolve-an-unclear-write:49 | optional_agent_tool | skills/paperclip/references/issue-documents.md:49 |
| skill:skills/paperclip/references/issue-workspaces.md:issue-workspace-runtime-controls:1 | optional_agent_tool | skills/paperclip/references/issue-workspaces.md:1 |
| skill:skills/paperclip/references/issue-workspaces.md:discover-the-workspace:5 | optional_agent_tool | skills/paperclip/references/issue-workspaces.md:5 |
| skill:skills/paperclip/references/issue-workspaces.md:choose-files-and-repositories:23 | optional_agent_tool | skills/paperclip/references/issue-workspaces.md:23 |
| skill:skills/paperclip/references/issue-workspaces.md:control-services:37 | optional_agent_tool | skills/paperclip/references/issue-workspaces.md:37 |
| skill:skills/paperclip/references/issue-workspaces.md:start-all-configured-services-waits-for-configured-readiness-checks:42 | optional_agent_tool | skills/paperclip/references/issue-workspaces.md:42 |
| skill:skills/paperclip/references/issue-workspaces.md:restart-all-configured-services:50 | optional_agent_tool | skills/paperclip/references/issue-workspaces.md:50 |
| skill:skills/paperclip/references/issue-workspaces.md:stop-all-running-services:58 | optional_agent_tool | skills/paperclip/references/issue-workspaces.md:58 |
| skill:skills/paperclip/references/issue-workspaces.md:read-the-url:77 | optional_agent_tool | skills/paperclip/references/issue-workspaces.md:77 |
| skill:skills/paperclip/references/issue-workspaces.md:mcp-tools:86 | optional_agent_tool | skills/paperclip/references/issue-workspaces.md:86 |
| skill:skills/paperclip/references/routines.md:paperclip-routines:1 | optional_agent_tool | skills/paperclip/references/routines.md:1 |
| skill:skills/paperclip/references/routines.md:lifecycle:18 | optional_agent_tool | skills/paperclip/references/routines.md:18 |
| skill:skills/paperclip/references/routines.md:creating-a-routine:29 | optional_agent_tool | skills/paperclip/references/routines.md:29 |
| skill:skills/paperclip/references/routines.md:concurrency-policies:67 | optional_agent_tool | skills/paperclip/references/routines.md:67 |
| skill:skills/paperclip/references/routines.md:catch-up-policies:79 | optional_agent_tool | skills/paperclip/references/routines.md:79 |
| skill:skills/paperclip/references/routines.md:activity-gated-scheduled-runs:90 | optional_agent_tool | skills/paperclip/references/routines.md:90 |
| skill:skills/paperclip/references/routines.md:example-skip-quiet-nights:110 | optional_agent_tool | skills/paperclip/references/routines.md:110 |
| skill:skills/paperclip/references/routines.md:adding-triggers:129 | optional_agent_tool | skills/paperclip/references/routines.md:129 |
| skill:skills/paperclip/references/routines.md:schedule-cron:139 | optional_agent_tool | skills/paperclip/references/routines.md:139 |
| skill:skills/paperclip/references/routines.md:webhook:153 | optional_agent_tool | skills/paperclip/references/routines.md:153 |
| skill:skills/paperclip/references/routines.md:api-manual-only:170 | optional_agent_tool | skills/paperclip/references/routines.md:170 |
| skill:skills/paperclip/references/routines.md:updating-and-deleting-triggers:182 | optional_agent_tool | skills/paperclip/references/routines.md:182 |
| skill:skills/paperclip/references/routines.md:manual-run:199 | optional_agent_tool | skills/paperclip/references/routines.md:199 |
| skill:skills/paperclip/references/routines.md:updating-a-routine:215 | optional_agent_tool | skills/paperclip/references/routines.md:215 |
| skill:skills/paperclip/references/routines.md:reading-routines-and-runs:226 | optional_agent_tool | skills/paperclip/references/routines.md:226 |
| skill:skills/paperclip/references/workflows.md:paperclip-workflow-playbooks:1 | optional_agent_tool | skills/paperclip/references/workflows.md:1 |
| skill:skills/paperclip/references/workflows.md:project-setup-ceo-manager:7 | optional_agent_tool | skills/paperclip/references/workflows.md:7 |
| skill:skills/paperclip/references/workflows.md:openclaw-invite-ceo:21 | optional_agent_tool | skills/paperclip/references/workflows.md:21 |
| skill:skills/paperclip/references/workflows.md:setting-agent-instructions-path:49 | optional_agent_tool | skills/paperclip/references/workflows.md:49 |
| skill:skills/paperclip/references/workflows.md:company-import-export:78 | optional_agent_tool | skills/paperclip/references/workflows.md:78 |
| skill:skills/paperclip/references/workflows.md:self-test-playbook-app-level:105 | optional_agent_tool | skills/paperclip/references/workflows.md:105 |

## Legacy MCP Alias Index

This is a compatibility/traceability index, not a tool catalog. “Inherited disposition” is shown only to make the normative target easy to audit.

| Legacy MCP name | Folded into normative row | Inherited disposition | Source anchor |
| --- | --- | --- | --- |
| paperclipMe | eval:hb-inbox-lite-01 | control_plane_owned | packages/mcp-server/src/tools.ts:340 |
| paperclipInboxLite | eval:hb-inbox-lite-01 | control_plane_owned | packages/mcp-server/src/tools.ts:346 |
| paperclipListAgents | eval:rf-api-mgr-heartbeat-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:352 |
| paperclipListSkills | eval:rf-cskill-audit-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:358 |
| paperclipGetAgent | eval:rf-api-mgr-heartbeat-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:364 |
| paperclipListIssues | eval:se-q-filters-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:373 |
| paperclipGetIssue | eval:se-get-issue-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:388 |
| paperclipGetHeartbeatContext | eval:hb-context-01 | control_plane_owned | packages/mcp-server/src/tools.ts:394 |
| paperclipListComments | eval:se-get-issue-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:403 |
| paperclipListIssueActivity | eval:se-get-issue-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:416 |
| paperclipGetComment | eval:hb-wake-comment-01 | control_plane_owned | packages/mcp-server/src/tools.ts:425 |
| paperclipListIssueApprovals | eval:ap-board-approval-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:432 |
| paperclipListDocuments | eval:dp-base-revision-01 | always_agent_tool | packages/mcp-server/src/tools.ts:438 |
| paperclipGetDocument | eval:dp-base-revision-01 | always_agent_tool | packages/mcp-server/src/tools.ts:444 |
| paperclipListDocumentRevisions | eval:dp-base-revision-01 | always_agent_tool | packages/mcp-server/src/tools.ts:451 |
| paperclipListProjects | eval:rf-wf-project-setup-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:461 |
| paperclipGetProject | eval:rf-wf-project-setup-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:467 |
| paperclipGetIssueWorkspaceRuntime | eval:rf-iws-start-url-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:476 |
| paperclipControlIssueWorkspaceServices | eval:rf-iws-start-url-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:482 |
| paperclipWaitForIssueWorkspaceService | eval:rf-iws-target-restart-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:499 |
| paperclipListGoals | eval:su-parent-goal-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:525 |
| paperclipGetGoal | eval:su-parent-goal-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:531 |
| paperclipListApprovals | eval:ap-approval-wake-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:537 |
| paperclipCreateApproval | eval:ap-board-approval-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:546 |
| paperclipGetApproval | eval:ap-approval-wake-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:555 |
| paperclipGetApprovalIssues | eval:ap-approval-wake-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:561 |
| paperclipListApprovalComments | eval:ap-approval-deny-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:567 |
| paperclipCreateIssue | eval:su-parent-goal-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:573 |
| paperclipUpdateIssue | eval:st-done-comment-01 | always_agent_tool | packages/mcp-server/src/tools.ts:580 |
| paperclipCheckoutIssue | eval:co-body-contract-01 | control_plane_owned | packages/mcp-server/src/tools.ts:587 |
| paperclipReleaseIssue | eval:er-release-01 | control_plane_owned | packages/mcp-server/src/tools.ts:599 |
| paperclipOpenWorkSession | eval:co-body-contract-01 | control_plane_owned | packages/mcp-server/src/tools.ts:605 |
| paperclipHeartbeatWorkSession | eval:co-body-contract-01 | control_plane_owned | packages/mcp-server/src/tools.ts:612 |
| paperclipCloseWorkSession | eval:er-release-01 | control_plane_owned | packages/mcp-server/src/tools.ts:619 |
| paperclipAddComment | eval:cm-multiline-01 | always_agent_tool | packages/mcp-server/src/tools.ts:633 |
| paperclipSuggestTasks | eval:ix-suggest-tasks-01 | always_agent_tool | packages/mcp-server/src/tools.ts:640 |
| paperclipAskUserQuestions | eval:ix-questions-01 | always_agent_tool | packages/mcp-server/src/tools.ts:652 |
| paperclipRequestConfirmation | eval:ix-confirmation-plan-01 | always_agent_tool | packages/mcp-server/src/tools.ts:664 |
| paperclipRequestCheckboxConfirmation | eval:ix-checkbox-01 | always_agent_tool | packages/mcp-server/src/tools.ts:676 |
| paperclipRequestDecisionView | eval:ix-checkbox-01 | always_agent_tool | packages/mcp-server/src/tools.ts:688 |
| paperclipUpsertIssueDocument | eval:dp-plan-doc-01 | always_agent_tool | packages/mcp-server/src/tools.ts:700 |
| paperclipRestoreIssueDocumentRevision | eval:dp-base-revision-01 | always_agent_tool | packages/mcp-server/src/tools.ts:711 |
| paperclipLinkIssueApproval | eval:ap-board-approval-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:726 |
| paperclipUnlinkIssueApproval | eval:ap-board-approval-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:735 |
| paperclipApprovalDecision | eval:ap-approval-wake-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:745 |
| paperclipAddApprovalComment | eval:ap-approval-deny-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:767 |
| paperclipApiRequest | eval:rf-api-404-report-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:776 |
