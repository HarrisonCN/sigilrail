# Local browser setup (AUTONOMY, Phase A)

This is the optional, first-run path for **a new local Gateway** on supported
private POSIX storage. It provisions the existing Gateway API-key identity.
It is not a new identity system or a route on a running Gateway.

1. In a private interactive terminal, run `sigilrail setup-local`.
2. Open the literal loopback URL printed in that same terminal. Type the
   one-time code from the terminal into the page; it expires after five minutes.
3. Reveal the browser-generated Gateway key and save it in a password manager.
   Confirm that you saved it, then create the local administrator.
4. Start the Gateway with the printed config path (default below). Sign in at
   `http://127.0.0.1:4000/dashboard` with the saved Gateway key.

```sh
sigilrail start --config "$HOME/.sigilrail-local/gateway.json"
```

You do not create or edit the configuration file, export environment variables,
or initialize a database for this basic setup. You still start the Gateway
explicitly. The listening port shown by the first setup command is temporary;
it is not the Gateway's API port.

## Boundaries and recovery

- The CLI requires a private interactive terminal, refuses an existing
  auto-detected config or deployment override, and never modifies a populated
  setup directory. An optional `--directory` is a terminal option only. The web
  request cannot select a path, bind address, role, or policy. This is not a
  migration tool for existing installations.
- The standalone listener requires literal IPv4 loopback, matching Host and
  Origin for writes, bounded request bodies, a five-attempt limit, and a
  short-lived random terminal code. It rejects forwarding headers. Keep the
  terminal private. Malware or another process with access to your terminal or
  files is outside this same-host trust boundary. Do not proxy or expose setup.
- A 256-bit Gateway credential is generated in the browser. The browser sends
  only its SHA-256 verifier, alongside the terminal code in a POST body. The
  code and raw key are not in the URL or the configuration. The setup page
  does not persist the key in browser storage. Save it before submitting, so
  an interrupted response cannot leave you without the issued credential.
- The configuration is schema-validated, staged in the same private directory,
  synced, and published without replacing an existing target. The output
  explicitly opts into Gateway DNS rebinding protection and auth lockout.
  This path assumes a trusted local filesystem that supports directory sync
  and exclusive linking. Use a private, canonical path; do not use a network
  share or a symbolic link. If the result is uncertain, check the original
  terminal and the existing file. Never delete or recreate a configured
  administrator to make the setup page appear again.
- Windows native bootstrap is intentionally unavailable until Windows ACL,
  ownership, key custody and filesystem recovery have equivalent verified
  guarantees. This first slice was exercised on Linux; macOS was not
  independently qualified. Existing CLI deployment methods stay available.
- Provider onboarding, vault or SI Key store creation, model grants, budgets,
  browser-managed configuration, migration and supervised updates remain
  separate work. The wizard does not report any of those as enabled.

The browser regression uses an actual Linux terminal, the compiled CLI, a fresh
private directory and Gateway, and performs a real Dashboard sign-in. It makes
no provider request. Linux browser CI exercises the same flow, with the
independently installed npm tarball used for the Chromium check.
