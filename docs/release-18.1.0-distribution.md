# Sigilrail 18.1.0 distribution readback

Checked on 2026-12-09 UTC. This is a dated observation, not a promise that mutable
registry aliases will keep these values.

| Channel | Observed state | Identity |
|---|---|---|
| [GitHub release](https://github.com/HarrisonCN/sigilrail/releases/tag/v18.1.0) | 18.1.0 was initially published to GitHub only on 2026-12-07 at 02:44:09 UTC. | Tag commit `6e5080b5ea6d57e4f73bcc39e15c6b6551ddfc1c`; tarball SHA-256 `f94d2ae357aa90e4bd148fa0de47d12dc611bfe0ed338f38612e5577b806ad4b`. |
| [npm: canonical](https://registry.npmjs.org/@winstonsayno%2Fsigilrail) | `@winstonsayno/sigilrail@18.1.0` was published 2026-12-08 at 09:30:47 UTC; `latest` points to 18.1.0. | The downloaded tarball matched the GitHub release tarball byte-for-byte (same SHA-256). |
| [npm: legacy](https://registry.npmjs.org/@winstonsayno%2Fmcp-gateway) | `@winstonsayno/mcp-gateway` version 18.1.0 was published 2026-12-08 at 09:31:09 UTC; `latest` points to 18.1.0, `next` to 17.1.2 and `canary` to 17.0.0-rc.1. | The downloaded legacy tarball has SHA-256 `769abe38a8080c2d99d42adfc4ad4415e7a42fdbc80533142486bd92d30ca16f`. It is not the GitHub tarball. |
| [GHCR: exact tag and latest](https://github.com/HarrisonCN/sigilrail/pkgs/container/mcp-gateway/1721636494?tag=18.1.0) | Observed tags `18.1.0` and `latest` for `ghcr.io/harrisoncn/mcp-gateway`, listed for Linux amd64 and arm64. | OCI index digest `sha256:def1447c6fbf9800cb4a7df84f5dc7a37a3c9ae957707ec00f6946f80bd1989e`. |
| [GHCR: version-series aliases](https://github.com/HarrisonCN/sigilrail/pkgs/container/mcp-gateway/1721598581?tag=18.1) | Observed `:18` and `:18.1` on a different index. | OCI index digest `sha256:45ae196c00bad8472c1661b409cacc61c727a3f6fade7db0505c080f0be8908a`. |

For an explicit CLI version, install with `npm install -g @winstonsayno/sigilrail@18.1.0`
or install version 18.1.0 of the compatible `@winstonsayno/mcp-gateway` package.
The GitHub tarball is a third, local-file installation path. Registry signatures and
matching tarball bytes do not establish an independent npm build attestation.

The [Docker publish run](https://github.com/HarrisonCN/sigilrail/actions/runs/48026757423)
reports successful signing, signature verification and Trivy SARIF upload. Its
[workflow definition](https://github.com/HarrisonCN/sigilrail/actions/runs/48026757423/workflow)
checks out the requested release tag, so the workflow's displayed main commit
is not sufficient to identify the source of either OCI index. Treat the observed
digests as registry identities, not as verified source mappings. Pin and verify
the specific digest you intend to deploy; do not assume the four aliases are interchangeable.

The observed registry state does not update the repository’s pinned Helm, demo,
or docs-validation defaults. Distribution availability is separate from production qualification. The original
[one-time GitHub release exception](release-gates.md#1810-github-only-maintainer-exception)
does not record a passed gate and does not carry forward to 18.2.0.

## Provenance follow-up: 2026-12-09 UTC

The original snapshot above records what was established from registry aliases.
This follow-up correlates the current indexes with both historical build jobs.
The two indexes are distinct even though both builds used the 18.1.0 release
source commit, `6e5080b5ea6d57e4f73bcc39e15c6b6551ddfc1c`.

| Current aliases | OCI index digest | Build and registry evidence |
|---|---|---|
| `18`, `18.1` | `sha256:45ae196c00bad8472c1661b409cacc61c727a3f6fade7db0505c080f0be8908a` | [Docker #199](https://github.com/HarrisonCN/sigilrail/actions/runs/48026757423/job/147341250909) checked out the release tag. BuildKit logged the release SHA as the source for Linux amd64 and arm64; the OCI revision label emitted by the workflow instead contained its main SHA, `c7ad0faa583c3ef87ace2fcafeff17529febdddd`. The job signed and verified this index by digest. |
| `18.1.0`, `latest` | `sha256:def1447c6fbf9800cb4a7df84f5dc7a37a3c9ae957707ec00f6946f80bd1989e` | [Docker #200](https://github.com/HarrisonCN/sigilrail/actions/runs/48027792518/job/147344758636) checked out the release SHA directly. Its two BuildKit source revisions match that SHA. The job signed and verified this exact index, checked both platform image configs in GHCR for the release revision and version, and promoted only these two aliases. |

Direct registry readback confirmed both OCI indexes and their amd64/arm64
descriptors. The signature and per-platform configuration verification described
here are results from the linked jobs, not an independent rerun of cosign.
An image revision label alone does not establish what checkout was built.

Fresh downloads independently reproduced all three tarball hashes above: the
GitHub asset and canonical npm tarball have identical bytes; the legacy tarball
has a different hash. Both npm version records leave out `gitHead` and npm
attestation metadata. The [GitHub attestation record](https://api.github.com/repos/HarrisonCN/sigilrail/attestations/sha256:f94d2ae357aa90e4bd148fa0de47d12dc611bfe0ed338f38612e5577b806ad4b)
contains a SLSA v1 statement naming both tarball digests as subjects and the
release commit as the resolved dependency for the repository’s release-bundle
workflow. This links both observed npm tarballs to the recorded GitHub build
by digest, not by an npm-native attestation. This follow-up reads the statement;
it does not independently re-verify the Sigstore bundle.

## Independent verification of the existing 18.1.0 assets

The release asset and both npm package downloads reproduced the SHA-256
values above; both npm downloads also matched their SHA-512 registry
integrity values. Using the public GitHub attestation bundle and separately
fetched `gh attestation trusted-root` output, `gh attestation verify` accepted
both tarballs against `HarrisonCN/sigilrail/.github/workflows/release-bundle.yml`,
source digest `6e5080b5ea6d57e4f73bcc39e15c6b6551ddfc1c`, source ref
`refs/heads/main`, and the hosted-runner requirement.

Cosign v3.0.6 independently verified both exact OCI index digests in the table
against the repository's `docker.yml` workflow certificate identity and the
GitHub Actions OIDC issuer. Both runs verified the claims, transparency-log
evidence and certificate chain. Source-checkout mapping remains supported by
the build records above; the index signature authenticates its digest.
