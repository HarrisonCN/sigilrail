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

1. A manager saves a generated credential on the 393 px Dashboard. Saving
   sends no provider request. Discovery sends one request to an isolated
   Gemini-protocol HTTP fixture. An issuer signs in separately and creates an
   SI key for just one of the two allowed models. The local Base URL matches
   the Gateway. The unselected alias cannot dispatch; the selected one can.
2. Pause blocks inference. Two separate Gateway processes then try to reopen
   the same files, one with an incorrect vault master key and the other with
   an incorrect SI integrity key. Each must fail startup for the correct
   reason, without opening a listener.
3. Restarting with the right keys must retain the pause and the first usage
   record. The issuer resumes, invokes, rotates and invokes again. The old
   secret fails immediately. Revoking the replacement prevents further use.
4. A third successful Gateway process must still reject both secrets. Across
   all runs the fixture must see exactly three inference requests. The issuer
   must see exactly three distinct stored events, attributed to the two
   correct grant IDs, with six fixture tokens each. The manager sees none;
   the SI key cannot read the ledger. Unknown cost stays null. A final byte
   check looks for the generated secrets and test request/response strings
   in the three closed database files; it is not a forensic audit.

The [runner](../../scripts/omnigate/provider-restart-acceptance.mjs) creates
private temporary stores on the first start only. It restricts Gateway fetch
to the two expected Gemini URLs and redirects them to loopback. It removes
temporary data on normal completion, including handled failures.

## Interpret the result

- **0, controlled-pass**: the above checks passed, not full P0 qualification.
- **1, failed**: inspect the reported stage and source line. For setup/start,
  check the build, Playwright entry point, browser dependencies and local
  private storage. For discovery, issuance or recovery, investigate the
  indicated boundary; do not skip permission or integrity checks to retry.
- **2, blocked**: native Windows is not qualified by this test. The separate
  [Windows preflight](../../scripts/omnigate/windows-storage-preflight.mjs)
  checks rejection of unsupported storage, not successful persistence.

The fixture uses programmatic store initialization and preconfigured model
allowlists. It does **not** prove web-only provisioning, paid inference, real
vendor access or billing, strict monetary caps, power-loss recovery, Windows
usability or a public deployment. The test checks the durable Token
Intelligence ledger, not continuity of transient Dashboard counters.
