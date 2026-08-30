# Declarative agent profiles

Chorus agent fleets use the versioned, non-secret manifest described by
`config/agent-profiles.schema.json`. The reusable schema, reconciler and reference
state adapter live in Chorus because they are runtime behavior. Environment-specific
live manifests and host service definitions belong in the deployment repository.

The profile contract contains identity-independent intent: a stable key, display name,
native Chorus role, persona and skill bundle IDs, model policy, workspace/session
namespace, daemon directory key, environments and enabled state. It must not contain a
Chorus API key, ACA endpoint, caller credential, token, secret reference value or worker
managed identity. Those are host/infrastructure settings shared outside the profile.

## Commands

```bash
chorus profiles validate --manifest config/examples/agent-profiles.json --pretty
chorus profiles plan --manifest config/examples/agent-profiles.json --environment test --state .chorus/test-fleet.json --pretty
chorus profiles apply --manifest config/examples/agent-profiles.json --environment test --state .chorus/test-fleet.json --pretty
```

Every command emits JSON. `validate` checks the entire manifest. `plan` reads current
state and reports one `create`, `update`, `noop` or `error` per desired profile without
writing. `apply` first performs the same full validation and plan, then applies each
create/update independently so one profile failure is visible without hiding successful
profiles. Exit code 2 means invalid input, 1 means profile errors, and 0 means success.

The bundled JSON-file store is a non-secret reference adapter and local deployment
state file. Later deployment integrations provide the same `list`, `create` and `update`
operations for Chorus actors, credentials and supervised daemon instances. There is
intentionally no delete or implicit retirement operation. Removing a manifest entry
therefore leaves existing actors, workspaces and audit history untouched. To stop a
managed profile, retain it in the relevant environment and set `enabled` to `false`.

The command records every requested environment. Applying a profile to an environment
that is absent from `enabledEnvironments` creates or updates an `active: false` entry; it
does not silently omit that desired inactive state. Deployment automation should validate
its environment argument against its own approved environment list before invoking the
reconciler. The JSON-file adapter is atomic but not locked and is intended for one pipeline
writer at a time; live adapters must provide their own concurrency guarantees.

The checked-in JSON Schema is an editor and integration aid for the structural contract.
The command validator is authoritative: it also enforces cross-profile uniqueness,
registered roles/bundles and the relationship between `defaultModel` and
`modelAllowlist`, which JSON Schema alone does not express. Pipelines must run
`chorus profiles validate`, not rely only on generic schema validation.

The stable profile key is the reconciliation identity. Display names may change. Keys,
display names, workspace namespaces and daemon directory keys must each be unique across
the manifest; comparisons of names are case-insensitive. The default model must occur in
the non-empty allowlist.
