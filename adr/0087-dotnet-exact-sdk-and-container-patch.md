# ADR 0087 — Exact .NET SDK and container patch baseline

- Date: 2026-11-23
- Status: accepted (subject to same-SHA Actions CI/OIDC/Pages evidence in #190)
- Related issues: #190 (bounded); #15 and #10 remain open
- Scope: deterministic .NET tooling, not release attestation or personal data

## Context

Tao already locks all 20 NuGet graphs (ADR 0086) yet CI/OIDC used
`dotnet-version: '10.0.x'` and the API Dockerfile pulled unbounded
`sdk:10.0` and `aspnet:10.0` tags. Re-running the same source in a
future month could select a new SDK toolchain and runtime patch.
GitHub CI run 45196289910 (dotnet setup logs) actually selected
**SDK 10.0.404** and Core Runtime **10.0.15** on 2026-11-23.
The official Microsoft .NET 10 SDK Docker supported tag table lists
`10.0.404-noble`; official ASP.NET Docker supported tags list
`10.0.15-noble`. These use Ubuntu 24.04 (Noble).

## Decision

1. Root `global.json`: SDK `10.0.404`,
   `rollForward: disable`, `allowPrerelease: false`.
   Future SDK security upgrades require deliberate reviewed changes.
2. CI and real-browser OIDC GitHub Actions use
   `actions/setup-dotnet@v4` with `global-json-file: global.json`,
   not `dotnet-version: 10.0.x`. Both execute and assert
   `dotnet --version == 10.0.404` before NuGet locked restores.
3. API build image uses official `sdk:10.0.404-noble`, copies
   `global.json` and fails the actual Docker build if SDK differs.
   Runtime image uses `aspnet:10.0.15-noble` and checks its actual
   .NETCore.App and ASP.NETCore.App framework versions.
4. Python policy validator checks the source pin and workflow/Docker
   invariants with four negative/positive unit tests. Actual GitHub
   Actions and Docker build verify behavior independently. Do not
   bypass missing SDK with roll-forward or a floating image tag.
5. No API contracts, JWT/RLS, consent, export/erasure, cryptographic
   keys, migrations, E2E scenarios or security gates are altered.

## Evidence (test-first)

- RED `4ff7ab0`: four pure policy tests PASS; live CI fails
  *for exact missing SDK pin/global.json and floating workflows/images*.
  https://github.com/KeyserDSoze/Tao/actions/runs/45199024939
- GREEN and REFACTOR: commit/action IDs tracked in #190 after all
  three same-SHA workflows complete; no status inferred from a
  successful policy alone.

## Limitations and operations

A fixed version **tag** is NOT an immutable OCI digest, even though
it prevents automatic SDK/runtime version selection when correctly
checked. Microsoft may rebuild the same patch tag to incorporate OS
security updates; OCI image digest pinning, provenance/attestation and
SBOM/scanning are future steps under #15/#10. .NET SDK patch is frozen
but Node, Playwright/browser, runner host, npm registry, native toolchain
and Azure staging are not collectively bit-for-bit reproducible.
Security servicing requires a tracked, intentional, audited upgrade of
global.json, Docker tags and tests, retaining NuGet locked restores.

Official references:
- https://learn.microsoft.com/en-us/dotnet/core/tools/global-json
- https://github.com/actions/setup-dotnet
- https://github.com/dotnet/dotnet-docker/blob/main/README.sdk.md
- https://github.com/dotnet/dotnet-docker/blob/main/README.aspnet.md
- https://github.com/dotnet/dotnet-docker/blob/main/documentation/supported-tags.md

## Amendment 2026-12-23 — baseline raised to SDK 10.0.405 / runtime 10.0.16 (#269)

Reason: runtime and shared-framework packages up to 10.0.15 are affected by
[GHSA-jhxf-6qff-p2jg](https://github.com/advisories/GHSA-jhxf-6qff-p2jg) / CVE-2026-128145 (denial of service on crafted JSON or CBOR
input in `System.Text.Json`, `System.Formats.Cbor` and `Microsoft.Bcl.Cryptography`, CVSS 7.5, fixed in 10.0.16, released
2026-12-08). An SDK update alone does not patch a runtime image, so the SDK and both container stages move together.

- Official release metadata (`releases.json` of channel 10.0): 10.0.16 ships SDK **10.0.405** (feature band 10.0.4xx, the same
  as the previous baseline 10.0.404) and runtime/ASP.NET Core 10.0.16.
- `global.json` SDK `10.0.405` (the `rollForward` policy is unchanged); `Dockerfile.api` build stage checks
  `dotnet --version = 10.0.405`, runtime stage checks `Microsoft.NETCore.App` and `Microsoft.AspNetCore.App` `10.0.16`.
- ADR 0088 pinning rules apply unchanged; the multiarch index digests read from the Microsoft Artifact Registry
  (`Docker-Content-Digest` of the manifest list, with linux/amd64, linux/arm64 and linux/arm descriptors):
  - `sdk:10.0.405-noble@sha256:75e4e163eab3277548a21815b44d3ac4aef3ecfd86150ab7543ba9074555dc2e`
  - `aspnet:10.0.16-noble@sha256:48d998547a4ababd526e52f9d11420393ca8671648025978813ec7f46feae8b4`
- NuGet: `Microsoft.AspNetCore.Authentication.JwtBearer` and `Microsoft.AspNetCore.Mvc.Testing` 10.0.16; all locks
  regenerated and restored with `--locked-mode`. The direct `Microsoft.Bcl.Cryptography` 10.0.16 reference is still
  required: `Microsoft.IdentityModel.Tokens` (8.19.2, and also 8.25.0) depends on 10.0.2, which NuGet audit reports (NU1903)
  as soon as the reference is removed (checked with `dotnet nuget why`).
- Evidence is local, not CI: locked restore and `dotnet list package --vulnerable --include-transitive` clean on all six
  projects, `docker build` of `Dockerfile.api` on amd64, Domain and Integration tests. Only amd64 was built; arm64 and
  GitHub Actions were not run.
