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

## Optional: one Model Hub text model

For a **new installation only**, you can approve one exact model in the
terminal instead of writing YAML. In step 1 above, replace `MODEL_ID` with
a supported text model ID for your account, **never a credential**:

```sh
sigilrail setup-local --model-hub-preview gemini/MODEL_ID
```

The supported provider names are `openai`, `anthropic`, `gemini`, `xai`,
`deepseek`, `moonshot`, `qwen` and `zai`. Use a bare model ID, not a URL
or a provider path. The selection is **off by default** on the setup page.
Check the option before creating the administrator to grant only that model
to the existing local administrator. Leave it unchecked for the basic setup
without any Model Hub. No extra Gateway identity is created.

Supply the provider secret to the Gateway process through the indicated
environment variable at startup, e.g. `SIGILRAIL_PROVIDER_GEMINI_API_KEY`
for Gemini. The name is fixed to `SIGILRAIL_PROVIDER_<UPPERCASE_PROVIDER>_API_KEY`.
Do not enter the secret on the command line or in the setup page. The file
stores the variable name, not its value. Without the credential, the configured
model can be listed after sign-in but inference is refused before dispatch.

Open **Model Hub** in the Dashboard. A configured model is not confirmation
of availability or account access. Setup makes no provider request. Check the
listing where supported before intentionally submitting a prompt. Inference
can incur provider charges; this profile has **no monetary cap**. See the
[Model Hub text preview](model-hub-text-preview.md) for provider and deployment
limitations. This does not enable provider key management, universal SI Keys
or SDK endpoints.

## Boundaries and recovery

- The CLI requires a private interactive terminal, refuses an existing
  auto-detected config or deployment override, and never modifies a populated
  setup directory. An optional `--directory` is a terminal option only. The web
  request cannot choose a path, bind address, role, provider or model; it can
  only accept or decline an explicitly preapproved profile. This is not a
  migration tool for existing installations.
- The standalone listener requires literal IPv4 loopback, matching Host and
  Origin for writes, bounded request bodies, a five-attempt limit, and a
  short-lived random terminal code. It rejects forwarding headers. Keep the
  terminal private. Malware or another process with access to your terminal or
  files is outside this same-host trust boundary. Do not proxy or expose setup.
- A 256-bit Gateway credential is generated in the browser. The browser sends
  its SHA-256 verifier, the terminal code and, if offered, the profile
  decision in a POST body. The code and raw key are not in the URL
  or the configuration. The setup page does not persist the key in browser storage. Save it before submitting, so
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
- Managed provider credentials, vault or SI Key store creation, broader grants,
  budgets, browser-managed configuration, migration and supervised updates remain
  separate work. The wizard does not report any of those as enabled.

The browser regression uses an actual Linux terminal, the compiled CLI, a fresh
private directory and Gateway, and performs a real Dashboard sign-in. It covers
the default, unchecked and accepted offer paths, including a model check with
no credential and no upstream traffic. Linux browser CI exercises the same
flow, with the independently installed npm tarball used for the Chromium check.

For a **new local text relay** with its own encrypted Provider Vault and a
separate SI Key issuer, use the [relay setup option](universal-model-keys.md#set-up-a-new-local-relay-without-hand-editing-yaml)
instead of this basic administrator flow. The browser can generate both Gateway
login keys without printing them in the terminal. The relay still needs
operator-supplied storage roots and preapproved model IDs. The dedicated relay\ncommands can read the two roots at hidden terminal prompts instead of requiring\nexported environment variables. They never enter the setup page.
