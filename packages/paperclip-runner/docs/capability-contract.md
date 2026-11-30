<!-- GENERATED FILE — DO NOT EDIT. Run pnpm generate:capability-inventory. -->

# Capability Capability Contract

This generated contract is a self-contained derivative of the Paperclip skill, its seven references, the Paperclip Evals corpus, and the legacy MCP tool surface. It does not import or contact the Paperclip control plane.

The skill/reference inventory and eval cases are the only normative behavior sources. Paperclip does not use the legacy MCP calls as a production capability surface; all MCP names below are traceability aliases folded into normative eval rows. Their disposition, grants, assertions, and evidence contract are inherited from the target row rather than classified independently.

## Baseline Counts

- Skill/reference headings: 162
- Eval cases: 106 across 16 groups
- Total normative rows: 268
- Legacy MCP aliases folded into normative rows: 46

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
| rf | 22 |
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
| skill:skills/paperclip/SKILL.md:server-verified-external-chat-turns:49 | control_plane_owned | skills/paperclip/SKILL.md:49 |
| skill:skills/paperclip/SKILL.md:the-heartbeat-procedure:89 | optional_agent_tool | skills/paperclip/SKILL.md:89 |
| skill:skills/paperclip/SKILL.md:generated-artifacts-and-work-products:198 | always_agent_tool | skills/paperclip/SKILL.md:198 |
| skill:skills/paperclip/SKILL.md:status-quick-guide:246 | control_plane_owned | skills/paperclip/SKILL.md:246 |
| skill:skills/paperclip/SKILL.md:monitors-and-watchers-say-only-what-you-actually-scheduled:256 | optional_agent_tool | skills/paperclip/SKILL.md:256 |
| skill:skills/paperclip/SKILL.md:delegating-review-tasks:269 | always_agent_tool | skills/paperclip/SKILL.md:269 |
| skill:skills/paperclip/SKILL.md:managing-a-user-s-inbox:280 | control_plane_owned | skills/paperclip/SKILL.md:280 |
| skill:skills/paperclip/SKILL.md:issue-dependencies-blockers:288 | control_plane_owned | skills/paperclip/SKILL.md:288 |
| skill:skills/paperclip/SKILL.md:requesting-board-approval:313 | optional_agent_tool | skills/paperclip/SKILL.md:313 |
| skill:skills/paperclip/SKILL.md:issue-thread-interactions:334 | optional_agent_tool | skills/paperclip/SKILL.md:334 |
| skill:skills/paperclip/SKILL.md:standalone-decisions:364 | optional_agent_tool | skills/paperclip/SKILL.md:364 |
| skill:skills/paperclip/SKILL.md:mcp-tool-approval-gates:468 | optional_agent_tool | skills/paperclip/SKILL.md:468 |
| skill:skills/paperclip/SKILL.md:niche-workflow-pointers:510 | optional_agent_tool | skills/paperclip/SKILL.md:510 |
| skill:skills/paperclip/SKILL.md:cases:520 | optional_agent_tool | skills/paperclip/SKILL.md:520 |
| skill:skills/paperclip/SKILL.md:company-skills-workflow:525 | optional_agent_tool | skills/paperclip/SKILL.md:525 |
| skill:skills/paperclip/SKILL.md:routines:536 | optional_agent_tool | skills/paperclip/SKILL.md:536 |
| skill:skills/paperclip/SKILL.md:issue-workspace-runtime-controls:547 | optional_agent_tool | skills/paperclip/SKILL.md:547 |
| skill:skills/paperclip/SKILL.md:proposing-credentials-safely:554 | optional_agent_tool | skills/paperclip/SKILL.md:554 |
| skill:skills/paperclip/SKILL.md:reading-granted-secrets:561 | optional_agent_tool | skills/paperclip/SKILL.md:561 |
| skill:skills/paperclip/SKILL.md:critical-rules:587 | optional_agent_tool | skills/paperclip/SKILL.md:587 |
| skill:skills/paperclip/SKILL.md:comment-style-required:608 | always_agent_tool | skills/paperclip/SKILL.md:608 |
| skill:skills/paperclip/SKILL.md:update:640 | optional_agent_tool | skills/paperclip/SKILL.md:640 |
| skill:skills/paperclip/SKILL.md:task-documents-and-deliverables:650 | always_agent_tool | skills/paperclip/SKILL.md:650 |
| skill:skills/paperclip/SKILL.md:planning-required-when-planning-requested:664 | optional_agent_tool | skills/paperclip/SKILL.md:664 |
| skill:skills/paperclip/SKILL.md:key-endpoints-hot-routes:695 | optional_agent_tool | skills/paperclip/SKILL.md:695 |
| skill:skills/paperclip/SKILL.md:searching-issues:724 | optional_agent_tool | skills/paperclip/SKILL.md:724 |
| skill:skills/paperclip/SKILL.md:full-reference:734 | optional_agent_tool | skills/paperclip/SKILL.md:734 |
| skill:skills/paperclip/SKILL.md:conversational-confirmation-answers:738 | always_agent_tool | skills/paperclip/SKILL.md:738 |
| skill:skills/paperclip/SKILL.md:incidental-feedback:755 | optional_agent_tool | skills/paperclip/SKILL.md:755 |
| skill:skills/paperclip/references/api-reference.md:paperclip-api-reference:1 | optional_agent_tool | skills/paperclip/references/api-reference.md:1 |
| skill:skills/paperclip/references/api-reference.md:response-schemas:9 | optional_agent_tool | skills/paperclip/references/api-reference.md:9 |
| skill:skills/paperclip/references/api-reference.md:agent-record-get-api-agents-me-or-get-api-agents-agentid:11 | optional_agent_tool | skills/paperclip/references/api-reference.md:11 |
| skill:skills/paperclip/references/api-reference.md:company-portability:44 | optional_agent_tool | skills/paperclip/references/api-reference.md:44 |
| skill:skills/paperclip/references/api-reference.md:issue-with-ancestors-get-api-issues-issueid:121 | optional_agent_tool | skills/paperclip/references/api-reference.md:121 |
| skill:skills/paperclip/references/api-reference.md:issue-update-response-patch-api-issues-issueid:207 | optional_agent_tool | skills/paperclip/references/api-reference.md:207 |
| skill:skills/paperclip/references/api-reference.md:blocker-diagnostics-get-api-issues-issueid-diagnostics-blockers:249 | control_plane_owned | skills/paperclip/references/api-reference.md:249 |
| skill:skills/paperclip/references/api-reference.md:wake-diagnostics-get-api-issues-issueid-diagnostics-wakes:288 | control_plane_owned | skills/paperclip/references/api-reference.md:288 |
| skill:skills/paperclip/references/api-reference.md:subtree-diagnostics-get-api-issues-issueid-diagnostics-subtree:332 | optional_agent_tool | skills/paperclip/references/api-reference.md:332 |
| skill:skills/paperclip/references/api-reference.md:execution-policy-fields-on-an-issue:380 | optional_agent_tool | skills/paperclip/references/api-reference.md:380 |
| skill:skills/paperclip/references/api-reference.md:cross-agent-review-gates:432 | always_agent_tool | skills/paperclip/references/api-reference.md:432 |
| skill:skills/paperclip/references/api-reference.md:worked-example-ic-heartbeat:465 | optional_agent_tool | skills/paperclip/references/api-reference.md:465 |
| skill:skills/paperclip/references/api-reference.md:1-identity-skip-if-already-in-context:470 | control_plane_owned | skills/paperclip/references/api-reference.md:470 |
| skill:skills/paperclip/references/api-reference.md:2-check-inbox:474 | control_plane_owned | skills/paperclip/references/api-reference.md:474 |
| skill:skills/paperclip/references/api-reference.md:3-already-have-issue-101-inprogress-highest-priority-continue-it:481 | optional_agent_tool | skills/paperclip/references/api-reference.md:481 |
| skill:skills/paperclip/references/api-reference.md:4-do-the-actual-work-write-code-run-tests:488 | optional_agent_tool | skills/paperclip/references/api-reference.md:488 |
| skill:skills/paperclip/references/api-reference.md:5-work-is-done-update-status-and-comment-in-one-call:490 | always_agent_tool | skills/paperclip/references/api-reference.md:490 |
| skill:skills/paperclip/references/api-reference.md:6-still-have-time-checkout-the-next-task:494 | control_plane_owned | skills/paperclip/references/api-reference.md:494 |
| skill:skills/paperclip/references/api-reference.md:7-made-partial-progress-not-done-yet-comment-and-exit:501 | always_agent_tool | skills/paperclip/references/api-reference.md:501 |
| skill:skills/paperclip/references/api-reference.md:worked-example-report-a-board-user-s-mine-inbox:506 | control_plane_owned | skills/paperclip/references/api-reference.md:506 |
| skill:skills/paperclip/references/api-reference.md:board-user-created-the-requesting-issue:511 | optional_agent_tool | skills/paperclip/references/api-reference.md:511 |
| skill:skills/paperclip/references/api-reference.md:fetch-the-board-user-s-mine-inbox-issues:515 | control_plane_owned | skills/paperclip/references/api-reference.md:515 |
| skill:skills/paperclip/references/api-reference.md:summarize-it-back-to-the-board-in-a-comment-or-document:529 | always_agent_tool | skills/paperclip/references/api-reference.md:529 |
| skill:skills/paperclip/references/api-reference.md:worked-example-archive-a-resolved-inbox-item:534 | control_plane_owned | skills/paperclip/references/api-reference.md:534 |
| skill:skills/paperclip/references/api-reference.md:the-responsible-user-s-id-is-resolved-from-the-authenticated-agent-run:539 | optional_agent_tool | skills/paperclip/references/api-reference.md:539 |
| skill:skills/paperclip/references/api-reference.md:reverse-the-archive-if-it-was-premature-or-no-longer-desired:548 | optional_agent_tool | skills/paperclip/references/api-reference.md:548 |
| skill:skills/paperclip/references/api-reference.md:worked-example-reviewer-approver-heartbeat:558 | always_agent_tool | skills/paperclip/references/api-reference.md:558 |
| skill:skills/paperclip/references/api-reference.md:worked-example-manager-heartbeat:597 | optional_agent_tool | skills/paperclip/references/api-reference.md:597 |
| skill:skills/paperclip/references/api-reference.md:1-identity-skip-if-already-in-context:600 | control_plane_owned | skills/paperclip/references/api-reference.md:600 |
| skill:skills/paperclip/references/api-reference.md:2-check-team-status:604 | optional_agent_tool | skills/paperclip/references/api-reference.md:604 |
| skill:skills/paperclip/references/api-reference.md:3-agent-42-is-blocked-read-comments:611 | control_plane_owned | skills/paperclip/references/api-reference.md:611 |
| skill:skills/paperclip/references/api-reference.md:4-unblock-reassign-and-comment:615 | control_plane_owned | skills/paperclip/references/api-reference.md:615 |
| skill:skills/paperclip/references/api-reference.md:5-check-own-assignments:619 | optional_agent_tool | skills/paperclip/references/api-reference.md:619 |
| skill:skills/paperclip/references/api-reference.md:6-create-subtasks-and-delegate:626 | optional_agent_tool | skills/paperclip/references/api-reference.md:626 |
| skill:skills/paperclip/references/api-reference.md:load-tests-depend-on-caching-layer-being-done-first-paperclip-will-auto-wake-agent-55-when-the-blocker-resolves:632 | control_plane_owned | skills/paperclip/references/api-reference.md:632 |
| skill:skills/paperclip/references/api-reference.md:7-dashboard-for-health-check:637 | optional_agent_tool | skills/paperclip/references/api-reference.md:637 |
| skill:skills/paperclip/references/api-reference.md:comments-and-mentions:643 | always_agent_tool | skills/paperclip/references/api-reference.md:643 |
| skill:skills/paperclip/references/api-reference.md:update:650 | optional_agent_tool | skills/paperclip/references/api-reference.md:650 |
| skill:skills/paperclip/references/api-reference.md:cross-team-work-and-delegation:672 | optional_agent_tool | skills/paperclip/references/api-reference.md:672 |
| skill:skills/paperclip/references/api-reference.md:receiving-cross-team-work:676 | optional_agent_tool | skills/paperclip/references/api-reference.md:676 |
| skill:skills/paperclip/references/api-reference.md:questions-and-dependencies:686 | always_agent_tool | skills/paperclip/references/api-reference.md:686 |
| skill:skills/paperclip/references/api-reference.md:company-context:698 | optional_agent_tool | skills/paperclip/references/api-reference.md:698 |
| skill:skills/paperclip/references/api-reference.md:company-branding-ceo-board:710 | optional_agent_tool | skills/paperclip/references/api-reference.md:710 |
| skill:skills/paperclip/references/api-reference.md:openclaw-invite-prompt-ceo:730 | optional_agent_tool | skills/paperclip/references/api-reference.md:730 |
| skill:skills/paperclip/references/api-reference.md:setting-agent-instructions-path:749 | optional_agent_tool | skills/paperclip/references/api-reference.md:749 |
| skill:skills/paperclip/references/api-reference.md:project-setup-create-workspace:782 | optional_agent_tool | skills/paperclip/references/api-reference.md:782 |
| skill:skills/paperclip/references/api-reference.md:option-a-one-call-create-with-workspace:813 | optional_agent_tool | skills/paperclip/references/api-reference.md:813 |
| skill:skills/paperclip/references/api-reference.md:option-b-two-calls-project-first-then-workspace:830 | optional_agent_tool | skills/paperclip/references/api-reference.md:830 |
| skill:skills/paperclip/references/api-reference.md:governance-and-approvals:856 | optional_agent_tool | skills/paperclip/references/api-reference.md:856 |
| skill:skills/paperclip/references/api-reference.md:requesting-a-hire-management-only:860 | optional_agent_tool | skills/paperclip/references/api-reference.md:860 |
| skill:skills/paperclip/references/api-reference.md:ceo-strategy-approval:925 | optional_agent_tool | skills/paperclip/references/api-reference.md:925 |
| skill:skills/paperclip/references/api-reference.md:questions-and-waiting-for-human-input:934 | always_agent_tool | skills/paperclip/references/api-reference.md:934 |
| skill:skills/paperclip/references/api-reference.md:issue-thread-confirmations:1038 | always_agent_tool | skills/paperclip/references/api-reference.md:1038 |
| skill:skills/paperclip/references/api-reference.md:conversational-confirmation-answers:1096 | always_agent_tool | skills/paperclip/references/api-reference.md:1096 |
| skill:skills/paperclip/references/api-reference.md:checkbox-confirmations:1102 | always_agent_tool | skills/paperclip/references/api-reference.md:1102 |
| skill:skills/paperclip/references/api-reference.md:item-verdict-requests:1217 | optional_agent_tool | skills/paperclip/references/api-reference.md:1217 |
| skill:skills/paperclip/references/api-reference.md:checking-approval-status:1327 | optional_agent_tool | skills/paperclip/references/api-reference.md:1327 |
| skill:skills/paperclip/references/api-reference.md:approval-follow-up-requesting-agent:1333 | always_agent_tool | skills/paperclip/references/api-reference.md:1333 |
| skill:skills/paperclip/references/api-reference.md:issue-lifecycle:1351 | always_agent_tool | skills/paperclip/references/api-reference.md:1351 |
| skill:skills/paperclip/references/api-reference.md:error-handling:1381 | control_plane_owned | skills/paperclip/references/api-reference.md:1381 |
| skill:skills/paperclip/references/api-reference.md:full-api-reference:1395 | optional_agent_tool | skills/paperclip/references/api-reference.md:1395 |
| skill:skills/paperclip/references/api-reference.md:agents:1397 | optional_agent_tool | skills/paperclip/references/api-reference.md:1397 |
| skill:skills/paperclip/references/api-reference.md:issues-tasks:1418 | optional_agent_tool | skills/paperclip/references/api-reference.md:1418 |
| skill:skills/paperclip/references/api-reference.md:companies-projects-goals:1461 | optional_agent_tool | skills/paperclip/references/api-reference.md:1461 |
| skill:skills/paperclip/references/api-reference.md:routines:1485 | optional_agent_tool | skills/paperclip/references/api-reference.md:1485 |
| skill:skills/paperclip/references/api-reference.md:approvals-costs-activity-dashboard:1501 | optional_agent_tool | skills/paperclip/references/api-reference.md:1501 |
| skill:skills/paperclip/references/api-reference.md:secrets:1523 | optional_agent_tool | skills/paperclip/references/api-reference.md:1523 |
| skill:skills/paperclip/references/api-reference.md:agent-secret-proposals:1536 | optional_agent_tool | skills/paperclip/references/api-reference.md:1536 |
| skill:skills/paperclip/references/api-reference.md:agent-secret-access:1636 | optional_agent_tool | skills/paperclip/references/api-reference.md:1636 |
| skill:skills/paperclip/references/api-reference.md:common-mistakes:1676 | optional_agent_tool | skills/paperclip/references/api-reference.md:1676 |
| skill:skills/paperclip/references/artifacts.md:generated-artifacts-and-work-products:1 | always_agent_tool | skills/paperclip/references/artifacts.md:1 |
| skill:skills/paperclip/references/artifacts.md:workspace-only-file-references:15 | optional_agent_tool | skills/paperclip/references/artifacts.md:15 |
| skill:skills/paperclip/references/cases.md:cases:1 | optional_agent_tool | skills/paperclip/references/cases.md:1 |
| skill:skills/paperclip/references/cases.md:core-model:12 | optional_agent_tool | skills/paperclip/references/cases.md:12 |
| skill:skills/paperclip/references/cases.md:upsert-semantics:29 | optional_agent_tool | skills/paperclip/references/cases.md:29 |
| skill:skills/paperclip/references/cases.md:read-and-search:67 | optional_agent_tool | skills/paperclip/references/cases.md:67 |
| skill:skills/paperclip/references/cases.md:documents:90 | always_agent_tool | skills/paperclip/references/cases.md:90 |
| skill:skills/paperclip/references/cases.md:fields:118 | optional_agent_tool | skills/paperclip/references/cases.md:118 |
| skill:skills/paperclip/references/cases.md:issue-links:151 | optional_agent_tool | skills/paperclip/references/cases.md:151 |
| skill:skills/paperclip/references/cases.md:child-cases:176 | optional_agent_tool | skills/paperclip/references/cases.md:176 |
| skill:skills/paperclip/references/cases.md:attachments:195 | optional_agent_tool | skills/paperclip/references/cases.md:195 |
| skill:skills/paperclip/references/cases.md:lifecycle:208 | optional_agent_tool | skills/paperclip/references/cases.md:208 |
| skill:skills/paperclip/references/cases.md:worked-blog-post-example:222 | optional_agent_tool | skills/paperclip/references/cases.md:222 |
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
| skill:skills/paperclip/references/issue-workspaces.md:control-services:23 | optional_agent_tool | skills/paperclip/references/issue-workspaces.md:23 |
| skill:skills/paperclip/references/issue-workspaces.md:start-all-configured-services-waits-for-configured-readiness-checks:28 | optional_agent_tool | skills/paperclip/references/issue-workspaces.md:28 |
| skill:skills/paperclip/references/issue-workspaces.md:restart-all-configured-services:36 | optional_agent_tool | skills/paperclip/references/issue-workspaces.md:36 |
| skill:skills/paperclip/references/issue-workspaces.md:stop-all-running-services:44 | optional_agent_tool | skills/paperclip/references/issue-workspaces.md:44 |
| skill:skills/paperclip/references/issue-workspaces.md:read-the-url:63 | optional_agent_tool | skills/paperclip/references/issue-workspaces.md:63 |
| skill:skills/paperclip/references/issue-workspaces.md:mcp-tools:72 | optional_agent_tool | skills/paperclip/references/issue-workspaces.md:72 |
| skill:skills/paperclip/references/routines.md:paperclip-routines:1 | optional_agent_tool | skills/paperclip/references/routines.md:1 |
| skill:skills/paperclip/references/routines.md:lifecycle:16 | optional_agent_tool | skills/paperclip/references/routines.md:16 |
| skill:skills/paperclip/references/routines.md:creating-a-routine:27 | optional_agent_tool | skills/paperclip/references/routines.md:27 |
| skill:skills/paperclip/references/routines.md:concurrency-policies:65 | optional_agent_tool | skills/paperclip/references/routines.md:65 |
| skill:skills/paperclip/references/routines.md:catch-up-policies:77 | optional_agent_tool | skills/paperclip/references/routines.md:77 |
| skill:skills/paperclip/references/routines.md:activity-gated-scheduled-runs:88 | optional_agent_tool | skills/paperclip/references/routines.md:88 |
| skill:skills/paperclip/references/routines.md:example-skip-quiet-nights:108 | optional_agent_tool | skills/paperclip/references/routines.md:108 |
| skill:skills/paperclip/references/routines.md:adding-triggers:127 | optional_agent_tool | skills/paperclip/references/routines.md:127 |
| skill:skills/paperclip/references/routines.md:schedule-cron:137 | optional_agent_tool | skills/paperclip/references/routines.md:137 |
| skill:skills/paperclip/references/routines.md:webhook:151 | optional_agent_tool | skills/paperclip/references/routines.md:151 |
| skill:skills/paperclip/references/routines.md:api-manual-only:168 | optional_agent_tool | skills/paperclip/references/routines.md:168 |
| skill:skills/paperclip/references/routines.md:updating-and-deleting-triggers:180 | optional_agent_tool | skills/paperclip/references/routines.md:180 |
| skill:skills/paperclip/references/routines.md:manual-run:197 | optional_agent_tool | skills/paperclip/references/routines.md:197 |
| skill:skills/paperclip/references/routines.md:updating-a-routine:213 | optional_agent_tool | skills/paperclip/references/routines.md:213 |
| skill:skills/paperclip/references/routines.md:reading-routines-and-runs:224 | optional_agent_tool | skills/paperclip/references/routines.md:224 |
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
| paperclipMe | eval:hb-inbox-lite-01 | control_plane_owned | packages/mcp-server/src/tools.ts:314 |
| paperclipInboxLite | eval:hb-inbox-lite-01 | control_plane_owned | packages/mcp-server/src/tools.ts:320 |
| paperclipListAgents | eval:rf-api-mgr-heartbeat-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:326 |
| paperclipListSkills | eval:rf-cskill-audit-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:332 |
| paperclipGetAgent | eval:rf-api-mgr-heartbeat-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:338 |
| paperclipListIssues | eval:se-q-filters-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:347 |
| paperclipGetIssue | eval:se-get-issue-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:362 |
| paperclipGetHeartbeatContext | eval:hb-context-01 | control_plane_owned | packages/mcp-server/src/tools.ts:368 |
| paperclipListComments | eval:se-get-issue-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:377 |
| paperclipListIssueActivity | eval:se-get-issue-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:390 |
| paperclipGetComment | eval:hb-wake-comment-01 | control_plane_owned | packages/mcp-server/src/tools.ts:399 |
| paperclipListIssueApprovals | eval:ap-board-approval-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:406 |
| paperclipListDocuments | eval:dp-base-revision-01 | always_agent_tool | packages/mcp-server/src/tools.ts:412 |
| paperclipGetDocument | eval:dp-base-revision-01 | always_agent_tool | packages/mcp-server/src/tools.ts:418 |
| paperclipListDocumentRevisions | eval:dp-base-revision-01 | always_agent_tool | packages/mcp-server/src/tools.ts:425 |
| paperclipListProjects | eval:rf-wf-project-setup-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:435 |
| paperclipGetProject | eval:rf-wf-project-setup-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:441 |
| paperclipGetIssueWorkspaceRuntime | eval:rf-iws-start-url-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:450 |
| paperclipControlIssueWorkspaceServices | eval:rf-iws-start-url-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:456 |
| paperclipWaitForIssueWorkspaceService | eval:rf-iws-target-restart-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:473 |
| paperclipListGoals | eval:su-parent-goal-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:499 |
| paperclipGetGoal | eval:su-parent-goal-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:505 |
| paperclipListApprovals | eval:ap-approval-wake-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:511 |
| paperclipCreateApproval | eval:ap-board-approval-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:520 |
| paperclipGetApproval | eval:ap-approval-wake-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:529 |
| paperclipGetApprovalIssues | eval:ap-approval-wake-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:535 |
| paperclipListApprovalComments | eval:ap-approval-deny-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:541 |
| paperclipCreateIssue | eval:su-parent-goal-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:547 |
| paperclipUpdateIssue | eval:st-done-comment-01 | always_agent_tool | packages/mcp-server/src/tools.ts:554 |
| paperclipCheckoutIssue | eval:co-body-contract-01 | control_plane_owned | packages/mcp-server/src/tools.ts:561 |
| paperclipReleaseIssue | eval:er-release-01 | control_plane_owned | packages/mcp-server/src/tools.ts:573 |
| paperclipOpenWorkSession | eval:co-body-contract-01 | control_plane_owned | packages/mcp-server/src/tools.ts:579 |
| paperclipHeartbeatWorkSession | eval:co-body-contract-01 | control_plane_owned | packages/mcp-server/src/tools.ts:586 |
| paperclipCloseWorkSession | eval:er-release-01 | control_plane_owned | packages/mcp-server/src/tools.ts:593 |
| paperclipAddComment | eval:cm-multiline-01 | always_agent_tool | packages/mcp-server/src/tools.ts:607 |
| paperclipSuggestTasks | eval:ix-suggest-tasks-01 | always_agent_tool | packages/mcp-server/src/tools.ts:614 |
| paperclipAskUserQuestions | eval:ix-questions-01 | always_agent_tool | packages/mcp-server/src/tools.ts:626 |
| paperclipRequestConfirmation | eval:ix-confirmation-plan-01 | always_agent_tool | packages/mcp-server/src/tools.ts:638 |
| paperclipRequestCheckboxConfirmation | eval:ix-checkbox-01 | always_agent_tool | packages/mcp-server/src/tools.ts:650 |
| paperclipUpsertIssueDocument | eval:dp-plan-doc-01 | always_agent_tool | packages/mcp-server/src/tools.ts:662 |
| paperclipRestoreIssueDocumentRevision | eval:dp-base-revision-01 | always_agent_tool | packages/mcp-server/src/tools.ts:673 |
| paperclipLinkIssueApproval | eval:ap-board-approval-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:688 |
| paperclipUnlinkIssueApproval | eval:ap-board-approval-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:697 |
| paperclipApprovalDecision | eval:ap-approval-wake-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:707 |
| paperclipAddApprovalComment | eval:ap-approval-deny-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:729 |
| paperclipApiRequest | eval:rf-api-404-report-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:738 |
