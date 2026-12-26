# Browser Performance Tracing

Built-in Cloud browser tracing has been retired from Paperclip Core. Core no
longer reads `PAPERCLIP_BROWSER_TRACES_*`, adds browser-tracing configuration to
the authenticated session, mounts `PageLoadTracker`, or renders
`HoneycombRunLink`.

Hosted deployments can provide browser tracing and run trace links through
deployment-managed plugins. Use a session-scoped `appShellOverlay` for a
tracing runtime that must survive route and company changes, and a `run`
`toolbarButton` for trace links. The slot lifecycle and context contracts are
owned by [Distribution plugins](plugins/DISTRIBUTION-PLUGINS.md) and the
[plugin SDK](../packages/plugins/sdk/README.md).

Core retains browser measurement and sanitization utilities under
`ui/src/lib/browser-tracing/` for plugin-backed integrations. These utilities
belong to the operator-gated Observability path, not the first-party Telemetry
system. A deployment plugin remains responsible for configuration, sampling,
export, credentials, and ensuring that attributes contain no task content,
URLs, query strings, user identifiers, or secrets.
