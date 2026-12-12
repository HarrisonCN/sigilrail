# Dashboard startup and sign-in

Open the Gateway's own **http://127.0.0.1:4000/dashboard** (replace the port
if configured differently), not the public demonstration site. The key icon is
also labeled **Sign in**. Use a configured **Gateway** API key or the deployment's
supported bearer token. Do not enter a Provider key or an `sk-si-` model key.
The Dashboard tests the credential against the local Gateway before saving it.
Unchecked “Remember on this device” uses the existing per-tab session storage;
checking it opts in to the existing persistent browser storage. Sign out removes
the stored credential and reloads the document to discard the previous identity's
rendered data and pending requests.

An Operator or Model Hub caller uses its configured Gateway identity. A
credential manager uses its **separate** configured Gateway identity for provider
slots. Successful sign-in does not grant management, inference or Feature Control
permissions. For the actual model and provider setup, see the
[Model Hub text preview](model-hub-text-preview.md) and
[Feature Control Center](feature-control.md).

## Windows source checkout

Use Node.js 24+ and PowerShell from an existing clean checkout:

```powershell
git pull --ff-only origin main
npm ci
npm run build
node dist/cli.js validate -c mcp-gateway.yml
node dist/cli.js start -c mcp-gateway.yml
```

No manual conversion of line endings or change to global Git settings is needed.
The repository marks Dashboard HTML as LF, and the HTTP CSP calculation also
handles LF, CRLF, and lone CR script line endings as interpreted by the HTML
parser. The Dashboard shell and existing in-memory preview can run independently
of the POSIX-only optional SQLite features. See the respective guides for local
encrypted vault, Universal Key persistence and managed metrics platform limits.

## Recover a failed page

1. Confirm the Gateway is listening at the direct address you opened. Do not
   disable CSP, DNS rebinding protection, browser security, or auth lockout.
2. Reload the page. A static notice means the core sign-in script did not
   initialize. If the notice disappears but a feature fails, you can still
   open the core sign-in dialog via the key button.
3. For a wrong credential, use a configured Gateway key. For lockout, wait for
   the configured interval instead of retrying. For Gateway unavailability,
   check the running process and the local address.
4. For a bug report, include the source commit or package version, OS/browser
   version, and redacted diagnostics. Do not include an Authorization header,
   key, configuration body or full request log. The root HTML element exposes
   fixed `data-sig-core`, `data-sig-auth`, and `data-sig-features` codes,
   plus a fixed module label if asynchronous feature work fails.

## Why the key did nothing

A real Chromium comparison of the same pre-fix page showed that LF HTML opened
the login UI while CRLF HTML produced a script CSP violation and the key did
nothing. The Gateway hashed raw checkout script bytes while the browser had
already normalized CRLF to LF. Both the Dashboard and Portal share this hash
function. The fix hashes normalized script text without relaxing script policy;
the core login script and the feature script have separate hashes. A fault in
the feature script no longer prevents the already-bound sign-in dialog from
verifying a credential.

The [browser smoke harness](../../scripts/dashboard-runtime-smoke.mjs) runs
against a real local CLI and browser. It exercises LF, CRLF and BOM variants,
bad and valid credentials, lockout, logout, the protected metrics switch, and
the separation between manager and caller. The isolated outage and feature
failure fixtures complement the real HTTP login checks, not replace them.
