# Verify Provider Keys across Gateway restarts

Run this check on an isolated Linux checkout with Node 24. It extends the
[onboarding smoke](../../scripts/provider-onboarding-browser-smoke.mjs) by
stopping the Node process, opening a new browser context, and checking three
SQLite stores across two restarts. It never needs a vendor account, your
Gateway configuration or a real API key.

## Run

From the repository root, use the same Playwright pin as Dashboard CI:

```sh
npm ci
npm run build
npm install --prefix .dashboard-browser --no-audit --no-fund --save-exact playwright@1.66.0
node .dashboard-browser/node_modules/playwright/cli.js install chromium
git rev-parse HEAD
node scripts/omnigate/provider-restart-acceptance.mjs .dashboard-browser/node_modules/playwright/index.mjs
```

Use a host with Chromium's OS dependencies installed. An optional second
argument selects a local browser executable. To run Firefox, install
`firefox` instead and set `DASHBOARD_SMOKE_BROWSER=firefox`. Record the
checkout SHA and the runner's JSON together. Do not enable browser tracing,
screenshots or request logging: one-time test secrets appear in the browser.

## What a controlled pass establishes

1. The runner uses the same provisioning code as `setup-model-relay` to
   initialize private temporary storage and configure exact Gemini and OpenAI
   text aliases. At a 393 px browser width, the manager saves two generated
   provider keys. Setup progress moves from zero to one to two saved slots.
   Saving and switching slots do not contact a provider.
2. The manager discovers models from the controlled providers and prepares a
   selection spanning both. Refreshing one catalog invalidates the previously
   prepared selection: the Gateway rejects it and the Dashboard clears it.
   A fresh selection succeeds and prefills only those two aliases after
   separate issuer sign-in. Neither review makes an upstream request or grants
   permissions. The issuer creates one SI Key, tests the local model catalog,
   and explicitly confirms a test inference. Cancelling the confirmation makes
   no request. The key can call both selected providers; the extra alias
   configured in the Gateway but not selected cannot dispatch.
3. Pausing the key blocks inference. Two separate Gateway processes then try
   to reopen the same files, one with an incorrect vault master key and the
   other with an incorrect SI integrity key. Each must fail startup for the
   correct reason without opening a listener.
4. The second successful startup retains the two provider keys, the paused
   SI Key, and its first usage event. The issuer resumes, calls the other
   provider using the same key, rotates, and invokes with the replacement.
   Revoking the replacement prevents further use.
5. The third successful startup still rejects both secrets. The issuer can
   read retained usage attributed to the appropriate issuance and provider;
   the provider manager cannot read the issuer's usage, and an SI Key cannot
   use the ledger API. Unknown cost stays null. A final byte scan of the three
   closed databases checks for the generated secrets and test request/response
   strings. It is not a forensic audit.

The [runner](../../scripts/omnigate/provider-restart-acceptance.mjs) routes
only the fixed Gemini and OpenAI model-list and text-inference URLs to its
local HTTP fixture. The fixture checks the correct provider key on each
request. The runner removes its temporary data on normal completion and
handled failures.

### Recorded run

At [commit `f9de802`](https://github.com/HarrisonCN/sigilrail/commit/f9de8021b41ba2f79054a0423fa2b9979ba5876d),
[Ubuntu Chromium](https://github.com/HarrisonCN/sigilrail/actions/runs/50268971115/job/155046132635)
recorded three successful starts, three catalog requests, three inference
requests, and three durable usage events totaling 18 fixture tokens. Those
are counts from that fixture run, not service limits or expected real usage.
The [Windows job at the same commit](https://github.com/HarrisonCN/sigilrail/actions/runs/50268971115/job/155046133175)
verified refusal of unsupported native storage; it skipped this positive
browser restart test. Its experimental DPAPI and NTFS checks do not qualify
Gateway storage under an ordinary Windows account.

## Interpret the result

- **0, controlled-pass**: the above checks passed, not full P0 qualification.
- **1, failed**: inspect the reported stage and source line. For setup/start,
  check the build, Playwright entry point, browser dependencies and local
  private storage. For discovery, issuance or recovery, investigate the
  indicated boundary; do not skip permission or integrity checks to retry.
- **2, blocked**: native Windows is not qualified by this test. The separate
  [Windows preflight](../../scripts/omnigate/windows-storage-preflight.mjs)
  checks rejection of unsupported storage, not successful persistence.

The fixture uses deployment-configured allowlists. It does **not** prove
web-only provisioning, real provider entitlements, paid inference, billing,
hard monetary or Token limits, whole-store rollback resistance, power-loss
recovery, native Windows persistence or public deployment. The test checks
the durable Token Intelligence ledger, not continuity of transient limits or
Dashboard counters.
