# Configuration coverage inventory

The [machine-readable matrix](configuration-coverage-v13.json) inventories the
published [v13 JSON Schema](../../schema/v13/config.schema.json). It is a static
source report, not a Gateway API, permission source, runtime registry or
configuration editor. No active deployment values, credentials, environment
variables, SQLite files or other operator inputs are read.

## Read the matrix

- A property row identifies its configuration path, module, JSON Pointer,
  schema types, and whether it is locally required in that schema branch.
  A declared schema default is pointed to, not copied. This doesn't establish
  a runtime default, a top-level requirement or the current effective value.
- Array elements use `[]`, tuple positions use indices and dynamic map entries
  use `{key}` or `{key:"pattern"}`. Union and conditional occurrences retain
  separate pointers. Read validation constraints at the source pointer; this
  report does not flatten disjunctions or reproduce runtime validation.
- Omitted metadata inherits `inheritedRowMetadata`. **Unreviewed** is not
  writable, safe to expose, managed, or unsupported. Unknown current and
  effective values stay **not collected**. Never use the matrix to grant access.
- `gaps` records sections where the published schema defers detail to runtime,
  as well as schema reference or dynamic-key limits the generator detects.
  `runtimeRows` is separate and manually evidenced; its entries do not inflate
  the published schema denominator.
- A reviewed classification is scoped to the specific entry and linked
  evidence. For example, the Prometheus switch has local operator permissions
  and can apply live; restart persistence and retained-revision restoration
  require the explicitly delegated managed store. Catalog and issuer
  feature status in the UI is not a switch for their deployment settings.

## Regenerate and check

From the repository root:

```sh
node scripts/configuration-coverage.mjs
node scripts/configuration-coverage.mjs --check
node --test scripts/configuration-coverage.test.mjs
```

Update the canonical schema through its existing generator first when a schema
change is intended. Docs CI rejects a missing, invalid or stale coverage file.
The fingerprint uses LF text so Windows CRLF checkouts produce the same result.
Schema changes add inventory entries; they do not automatically classify fields
or approve a web management surface.

## Limits

The summary reports explicit schema occurrences, unique paths, and how many
paths have evidenced management review. The schema contains intentionally
incomplete projections of legacy and runtime-only sections, including core
server settings. There is **no** full-repository classification or ordinary
business configuration web-coverage percentage yet. Expanding runtime loader
fields, CLI flags, environment override names and documented external inputs
requires separate source review. Dynamic apply, persistence, rollback, access
control and native Windows behavior need integration evidence before claiming
product coverage; a static source inventory cannot qualify those outcomes.
