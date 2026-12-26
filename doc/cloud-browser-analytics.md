# Cloud Browser Product Analytics

Built-in Cloud browser analytics has been retired from Paperclip Core. Core no
longer reads `PAPERCLIP_POSTHOG_*`, adds browser-analytics configuration to the
authenticated session, serves the `/_ph` proxy, or mounts
`ProductAnalyticsGate`. Self-hosted installs therefore load no analytics
scripts unless an operator adds an external integration.

Hosted deployments can provide browser analytics through a deployment-managed,
session-scoped `appShellOverlay`. The slot lifecycle is documented in
[Distribution plugins](plugins/DISTRIBUTION-PLUGINS.md) and the
[plugin SDK](../packages/plugins/sdk/README.md).

Core retains the browser-side analytics privacy and event helpers under
`ui/src/lib/analytics/`. A plugin can publish its client through the
`paperclip:product-analytics-client` DOM event and respond to
`paperclip:refresh-session-replay`; the bridge contract is defined in
`ui/src/lib/analytics/plugin-replay-bridge.ts`. The plugin remains responsible
for configuration, consent, transport, identity, feature flags, and preserving
Core's masking markers and secret redaction.
