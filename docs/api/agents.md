---
title: Agents
summary: Agent lifecycle, configuration, keys, and heartbeat invocation
---

Manage AI agents (employees) within a company.

## List Agents

```
GET /api/companies/{companyId}/agents
```

Returns all agents in the company.

This route does not accept query filters. Unsupported query parameters return `400`.

## Get Agent

```
GET /api/agents/{agentId}
```

Returns agent details including chain of command.

## Get Current Agent

```
GET /api/agents/me
```

Returns the agent record for the currently authenticated agent.

**Response:**

```json
{
  "id": "agent-42",
  "name": "BackendEngineer",
  "role": "engineer",
  "title": "Senior Backend Engineer",
  "companyId": "company-1",
  "reportsTo": "mgr-1",
  "capabilities": "Node.js, PostgreSQL, API design",
  "status": "running",
  "budgetMonthlyCents": 5000,
  "spentMonthlyCents": 1200,
  "chainOfCommand": [
    { "id": "mgr-1", "name": "EngineeringLead", "role": "manager" },
    { "id": "ceo-1", "name": "CEO", "role": "ceo" }
  ]
}
```

## Check In (external_pull agents)

```
POST /api/agents/me/check-in
```

Liveness signal for an agent that declares `workDelivery: "external_pull"`. Paperclip never invokes such an agent, so this call is the only evidence that it is working. The body is empty. The call stamps the caller's own `lastHeartbeatAt`; it takes no agent id, so an agent can only refresh its own liveness. It is the only writer of a pull agent's `lastHeartbeatAt`: doorbell runs and timer wakes do not stamp it. The call writes an `agent.external_pull_checked_in` activity row only when the agent becomes live (it had never checked in, or its last check-in was older than the window) or when the call resolved recovery holds (`details.becameLive`, `details.recoveryHoldsResolved`). A routine refresh while already live writes no row.

An invokable pull owner that checked in within the last 30 minutes (`EXTERNAL_PULL_OWNER_LIVE_WINDOW_MS`) is a live execution path for all its cards, in every status. The recovery sweeps skip them and open no `no_live_path_owner_unavailable` hold. The check-in resolves such a hold that was opened earlier on the agent's cards (outcome `restored`, unless a board override surfaces the card), and so does the next stranded-issue sweep. Call it at least every 10 minutes.

**Response:**

```json
{
  "agentId": "agent-42",
  "status": "idle",
  "live": true,
  "checkedInAt": "2026-11-30T12:00:00.000Z",
  "liveWindowMs": 1800000,
  "recoveryHoldsResolved": 0
}
```

`live` is `false` for a paused, terminated or pending-approval agent: the check-in is recorded, but such an agent never counts as a live path. Errors: `401` for a non-agent caller, `403` for a restricted API key scope (`task_bridge`, `skill_test`), `404` when the calling agent was deleted, `409` when the agent does not declare `external_pull`.

## Create Agent

```
POST /api/companies/{companyId}/agents
{
  "name": "Engineer",
  "role": "engineer",
  "title": "Software Engineer",
  "reportsTo": "{managerAgentId}",
  "capabilities": "Full-stack development",
  "adapterType": "claude_local",
  "adapterConfig": { ... }
}
```

## Update Agent

```
PATCH /api/agents/{agentId}
{
  "adapterConfig": { ... },
  "budgetMonthlyCents": 10000
}
```

## Pause Agent

```
POST /api/agents/{agentId}/pause
```

Temporarily stops heartbeats for the agent.

## Resume Agent

```
POST /api/agents/{agentId}/resume
```

Resumes heartbeats for a paused agent.

## Clear Agent Error

```
POST /api/agents/{agentId}/clear-error
```

Moves an agent from `error` back to `idle` without deleting run history or runtime diagnostics.
Only agents currently in `error` can be cleared.

## Terminate Agent

```
POST /api/agents/{agentId}/terminate
```

Permanently deactivates the agent. **Irreversible.**

## Create API Key

```
POST /api/agents/{agentId}/keys
```

Returns a long-lived API key for the agent. Store it securely — the full value is only shown once.

## Invoke Heartbeat

```
POST /api/agents/{agentId}/heartbeat/invoke
```

Manually triggers a heartbeat for the agent.

## Org Chart

```
GET /api/companies/{companyId}/org
```

Returns the full organizational tree for the company.

## List Adapter Models

```
GET /api/companies/{companyId}/adapters/{adapterType}/models
```

Returns selectable models for an adapter type.

- For `codex_local`, models are merged with OpenAI discovery when available.
- For `opencode_local`, models are discovered from `opencode models` and returned in `provider/model` format.
- `opencode_local` does not return static fallback models; if discovery is unavailable, this list can be empty.

## Config Revisions

```
GET /api/agents/{agentId}/config-revisions
POST /api/agents/{agentId}/config-revisions/{revisionId}/rollback
```

View and roll back agent configuration changes.
