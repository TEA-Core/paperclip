<!-- GENERATED FILE — DO NOT EDIT. Run pnpm generate:capability-inventory. -->

# Capability Capability Contract

This generated contract is a self-contained derivative of the Paperclip skill, its seven references, the Paperclip Evals corpus, and the legacy MCP tool surface. It does not import or contact the Paperclip control plane.

The skill/reference inventory and eval cases are the only normative behavior sources. Paperclip does not use the legacy MCP calls as a production capability surface; all MCP names below are traceability aliases folded into normative eval rows. Their disposition, grants, assertions, and evidence contract are inherited from the target row rather than classified independently.

## Baseline Counts

- Skill/reference headings: 176
- Eval cases: 106 across 16 groups
- Total normative rows: 282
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
| skill:skills/paperclip/SKILL.md:server-verified-external-chat-turns:54 | control_plane_owned | skills/paperclip/SKILL.md:54 |
| skill:skills/paperclip/SKILL.md:the-heartbeat-procedure:94 | optional_agent_tool | skills/paperclip/SKILL.md:94 |
| skill:skills/paperclip/SKILL.md:generated-artifacts-and-work-products:208 | always_agent_tool | skills/paperclip/SKILL.md:208 |
| skill:skills/paperclip/SKILL.md:offer-a-routine-after-recurring-work:254 | optional_agent_tool | skills/paperclip/SKILL.md:254 |
| skill:skills/paperclip/SKILL.md:areas-and-responsibilities:277 | optional_agent_tool | skills/paperclip/SKILL.md:277 |
| skill:skills/paperclip/SKILL.md:propose-a-bar-in-a-bar-conversation:296 | optional_agent_tool | skills/paperclip/SKILL.md:296 |
| skill:skills/paperclip/SKILL.md:propose-an-automation-in-an-automation-conversation:300 | optional_agent_tool | skills/paperclip/SKILL.md:300 |
| skill:skills/paperclip/SKILL.md:write-a-responsibility-s-status:304 | optional_agent_tool | skills/paperclip/SKILL.md:304 |
| skill:skills/paperclip/SKILL.md:status-quick-guide:310 | control_plane_owned | skills/paperclip/SKILL.md:310 |
| skill:skills/paperclip/SKILL.md:monitors-and-watchers-say-only-what-you-actually-scheduled:320 | optional_agent_tool | skills/paperclip/SKILL.md:320 |
| skill:skills/paperclip/SKILL.md:delegating-review-tasks:341 | always_agent_tool | skills/paperclip/SKILL.md:341 |
| skill:skills/paperclip/SKILL.md:managing-a-user-s-inbox:352 | control_plane_owned | skills/paperclip/SKILL.md:352 |
| skill:skills/paperclip/SKILL.md:issue-dependencies-blockers:360 | control_plane_owned | skills/paperclip/SKILL.md:360 |
| skill:skills/paperclip/SKILL.md:requesting-board-approval:385 | optional_agent_tool | skills/paperclip/SKILL.md:385 |
| skill:skills/paperclip/SKILL.md:issue-thread-interactions:406 | optional_agent_tool | skills/paperclip/SKILL.md:406 |
| skill:skills/paperclip/SKILL.md:standalone-decisions:436 | optional_agent_tool | skills/paperclip/SKILL.md:436 |
| skill:skills/paperclip/SKILL.md:mcp-tool-approval-gates:540 | optional_agent_tool | skills/paperclip/SKILL.md:540 |
| skill:skills/paperclip/SKILL.md:niche-workflow-pointers:582 | optional_agent_tool | skills/paperclip/SKILL.md:582 |
| skill:skills/paperclip/SKILL.md:cases:592 | optional_agent_tool | skills/paperclip/SKILL.md:592 |
| skill:skills/paperclip/SKILL.md:company-skills-workflow:597 | optional_agent_tool | skills/paperclip/SKILL.md:597 |
| skill:skills/paperclip/SKILL.md:routines:608 | optional_agent_tool | skills/paperclip/SKILL.md:608 |
| skill:skills/paperclip/SKILL.md:task-files-and-workspace-choices:620 | optional_agent_tool | skills/paperclip/SKILL.md:620 |
| skill:skills/paperclip/SKILL.md:issue-workspace-runtime-controls:628 | optional_agent_tool | skills/paperclip/SKILL.md:628 |
| skill:skills/paperclip/SKILL.md:proposing-credentials-safely:635 | optional_agent_tool | skills/paperclip/SKILL.md:635 |
| skill:skills/paperclip/SKILL.md:reading-granted-secrets:642 | optional_agent_tool | skills/paperclip/SKILL.md:642 |
| skill:skills/paperclip/SKILL.md:critical-rules:668 | optional_agent_tool | skills/paperclip/SKILL.md:668 |
| skill:skills/paperclip/SKILL.md:comment-style-required:689 | always_agent_tool | skills/paperclip/SKILL.md:689 |
| skill:skills/paperclip/SKILL.md:update:725 | optional_agent_tool | skills/paperclip/SKILL.md:725 |
| skill:skills/paperclip/SKILL.md:task-documents-and-deliverables:735 | always_agent_tool | skills/paperclip/SKILL.md:735 |
| skill:skills/paperclip/SKILL.md:planning-required-when-planning-requested:749 | optional_agent_tool | skills/paperclip/SKILL.md:749 |
| skill:skills/paperclip/SKILL.md:key-endpoints-hot-routes:780 | optional_agent_tool | skills/paperclip/SKILL.md:780 |
| skill:skills/paperclip/SKILL.md:searching-issues:810 | optional_agent_tool | skills/paperclip/SKILL.md:810 |
| skill:skills/paperclip/SKILL.md:full-reference:820 | optional_agent_tool | skills/paperclip/SKILL.md:820 |
| skill:skills/paperclip/SKILL.md:conversational-confirmation-answers:824 | always_agent_tool | skills/paperclip/SKILL.md:824 |
| skill:skills/paperclip/SKILL.md:incidental-feedback:841 | optional_agent_tool | skills/paperclip/SKILL.md:841 |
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
| skill:skills/paperclip/references/api-reference.md:worked-example-report-a-board-user-s-mine-inbox:512 | control_plane_owned | skills/paperclip/references/api-reference.md:512 |
| skill:skills/paperclip/references/api-reference.md:board-user-created-the-requesting-issue:517 | optional_agent_tool | skills/paperclip/references/api-reference.md:517 |
| skill:skills/paperclip/references/api-reference.md:fetch-the-board-user-s-mine-inbox-issues:521 | control_plane_owned | skills/paperclip/references/api-reference.md:521 |
| skill:skills/paperclip/references/api-reference.md:summarize-it-back-to-the-board-in-a-comment-or-document:535 | always_agent_tool | skills/paperclip/references/api-reference.md:535 |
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
| skill:skills/paperclip/references/api-reference.md:company-branding-ceo-board:716 | optional_agent_tool | skills/paperclip/references/api-reference.md:716 |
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
| skill:skills/paperclip/references/api-reference.md:conversational-confirmation-answers:1102 | always_agent_tool | skills/paperclip/references/api-reference.md:1102 |
| skill:skills/paperclip/references/api-reference.md:checkbox-confirmations:1108 | always_agent_tool | skills/paperclip/references/api-reference.md:1108 |
| skill:skills/paperclip/references/api-reference.md:item-verdict-requests:1223 | optional_agent_tool | skills/paperclip/references/api-reference.md:1223 |
| skill:skills/paperclip/references/api-reference.md:checking-approval-status:1333 | optional_agent_tool | skills/paperclip/references/api-reference.md:1333 |
| skill:skills/paperclip/references/api-reference.md:approval-follow-up-requesting-agent:1339 | always_agent_tool | skills/paperclip/references/api-reference.md:1339 |
| skill:skills/paperclip/references/api-reference.md:issue-lifecycle:1357 | always_agent_tool | skills/paperclip/references/api-reference.md:1357 |
| skill:skills/paperclip/references/api-reference.md:error-handling:1389 | control_plane_owned | skills/paperclip/references/api-reference.md:1389 |
| skill:skills/paperclip/references/api-reference.md:full-api-reference:1403 | optional_agent_tool | skills/paperclip/references/api-reference.md:1403 |
| skill:skills/paperclip/references/api-reference.md:agents:1405 | optional_agent_tool | skills/paperclip/references/api-reference.md:1405 |
| skill:skills/paperclip/references/api-reference.md:issues-tasks:1426 | optional_agent_tool | skills/paperclip/references/api-reference.md:1426 |
| skill:skills/paperclip/references/api-reference.md:companies-projects-goals:1469 | optional_agent_tool | skills/paperclip/references/api-reference.md:1469 |
| skill:skills/paperclip/references/api-reference.md:routines:1493 | optional_agent_tool | skills/paperclip/references/api-reference.md:1493 |
| skill:skills/paperclip/references/api-reference.md:areas-and-responsibilities:1517 | optional_agent_tool | skills/paperclip/references/api-reference.md:1517 |
| skill:skills/paperclip/references/api-reference.md:responsibility-bars:1538 | optional_agent_tool | skills/paperclip/references/api-reference.md:1538 |
| skill:skills/paperclip/references/api-reference.md:automation-conversations-and-standing-checks:1561 | optional_agent_tool | skills/paperclip/references/api-reference.md:1561 |
| skill:skills/paperclip/references/api-reference.md:dashboard-conversations:1577 | optional_agent_tool | skills/paperclip/references/api-reference.md:1577 |
| skill:skills/paperclip/references/api-reference.md:responsibility-status:1592 | optional_agent_tool | skills/paperclip/references/api-reference.md:1592 |
| skill:skills/paperclip/references/api-reference.md:approvals-costs-activity-dashboard:1608 | optional_agent_tool | skills/paperclip/references/api-reference.md:1608 |
| skill:skills/paperclip/references/api-reference.md:secrets:1630 | optional_agent_tool | skills/paperclip/references/api-reference.md:1630 |
| skill:skills/paperclip/references/api-reference.md:agent-secret-proposals:1643 | optional_agent_tool | skills/paperclip/references/api-reference.md:1643 |
| skill:skills/paperclip/references/api-reference.md:agent-secret-access:1743 | optional_agent_tool | skills/paperclip/references/api-reference.md:1743 |
| skill:skills/paperclip/references/api-reference.md:common-mistakes:1783 | optional_agent_tool | skills/paperclip/references/api-reference.md:1783 |
| skill:skills/paperclip/references/artifacts.md:generated-artifacts-and-work-products:1 | always_agent_tool | skills/paperclip/references/artifacts.md:1 |
| skill:skills/paperclip/references/artifacts.md:workspace-only-file-references:15 | optional_agent_tool | skills/paperclip/references/artifacts.md:15 |
| skill:skills/paperclip/references/cases.md:cases:1 | optional_agent_tool | skills/paperclip/references/cases.md:1 |
| skill:skills/paperclip/references/cases.md:core-model:43 | optional_agent_tool | skills/paperclip/references/cases.md:43 |
| skill:skills/paperclip/references/cases.md:upsert-semantics:62 | optional_agent_tool | skills/paperclip/references/cases.md:62 |
| skill:skills/paperclip/references/cases.md:start-and-hand-off-work:100 | optional_agent_tool | skills/paperclip/references/cases.md:100 |
| skill:skills/paperclip/references/cases.md:example-factory-instructions:249 | optional_agent_tool | skills/paperclip/references/cases.md:249 |
| skill:skills/paperclip/references/cases.md:read-and-search:272 | optional_agent_tool | skills/paperclip/references/cases.md:272 |
| skill:skills/paperclip/references/cases.md:task-documents-and-legacy-case-documents:355 | always_agent_tool | skills/paperclip/references/cases.md:355 |
| skill:skills/paperclip/references/cases.md:fields:389 | optional_agent_tool | skills/paperclip/references/cases.md:389 |
| skill:skills/paperclip/references/cases.md:issue-links:422 | optional_agent_tool | skills/paperclip/references/cases.md:422 |
| skill:skills/paperclip/references/cases.md:child-cases:447 | optional_agent_tool | skills/paperclip/references/cases.md:447 |
| skill:skills/paperclip/references/cases.md:attachments:466 | optional_agent_tool | skills/paperclip/references/cases.md:466 |
| skill:skills/paperclip/references/cases.md:lifecycle:479 | optional_agent_tool | skills/paperclip/references/cases.md:479 |
| skill:skills/paperclip/references/cases.md:worked-blog-post-example:493 | optional_agent_tool | skills/paperclip/references/cases.md:493 |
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
