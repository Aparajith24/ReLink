# Security and current limitations

**The default Docker executor is a meaningful isolation boundary, not a production-grade multi-tenant security boundary.** Docker daemon access remains a host privilege; no Kubernetes, seccomp custom profiles, gVisor/Firecracker, audit storage encryption or untrusted multi-tenant service is implemented.

## Docker sandbox

- Disposable container per command/service.
- Only the registered worktree and a per-run tool cache are mounted.
- Non-root user (`--cap-drop ALL`, `no-new-privileges`, PID/CPU/memory limits, read-only root filesystem with tmpfs `/tmp`).
- Docker execution is refused when Relink itself runs as host root (`uid=0` or `gid=0`).
- Network denied (`--network none`) by default; `execution.network: "registry"` opts into normal bridge networking for package downloads. It is not a registry allowlist.
- No host environment inherited; only explicit env/secret entries are passed.
- Command/service timeouts, container cleanup and log capture; secret values redacted from logs and evidence before writing.
- HTTP probes for `network: none` services run through `curl` inside the service container, so loopback works without exposing the container network.
- Containers receive random execution prefixes and `relink.managed=true` / `relink.executor=...` labels.
- `--init` is enabled for child-process reaping.

## Local mode

`--executor local` / `execution.mode: "local"` runs project scripts directly on the host with an allowlisted environment. It is an explicit dev-only opt-in and is not sandboxed. Use it only with trusted repositories/dev machines.

## GitHub App webhook service

- The `relink-webhook` service holds the GitHub App private key, webhook secret and host Docker
  daemon access. Run it on a dedicated, trusted host or container behind a TLS-terminating reverse
  proxy; do not expose it directly to the internet without TLS.
- Webhook requests are limited by body size and must pass an HMAC-SHA256 signature check over
  the raw request body before JSON parsing or event handling.
- Clone URLs from signed payloads must use `https://` on the configured `RELINK_GIT_HOST`
  (`github.com` by default); credentials in URLs are rejected. Tokens are passed to `git` through
  an ephemeral environment header, not embedded in the URL or written to disk. Local `file://`
  clones require an explicit test-only opt-in (`RELINK_ALLOW_LOCAL_CLONES=1`).
- The verification child process receives a minimal environment (`PATH`, `HOME`, `TMPDIR`,
  `LANG`, Docker client variables) plus explicit `RELINK_CHILD_ENV_ALLOWLIST` names. App
  credentials and the webhook secret are never forwarded, and error messages redact known secret
  values and tokens.
- Verification defaults to the Docker executor with `execution.network: "registry"` (normal
  bridge networking, not a registry allowlist). Use `RELINK_NETWORK=none` with a pre-warmed cache
  for offline runs. `RELINK_EXECUTOR=local` is unsandboxed and intended only for local testing.
- Per-job cloned workspaces are removed on success, failure and timeout; artifacts (report,
  summary, evidence, command logs) remain under `RELINK_ARTIFACTS_DIR` and must be treated as
  customer data. There is no artifact retention cleanup or access control yet.
- The service is single-host operation with a simple in-memory queue. It is not a multi-tenant
  sandbox, has no per-repository secret store, and does not verify `dependabot_alert` events.
  Host-level container cleanup, per-run networks and cache isolation remain open hardening work.

## Known security boundaries and limitations

- `execution.network: "registry"` uses a normal Docker bridge (internet access); use a pre-warmed cache or allowlisting proxy for offline/locked-down builds.
- Mounted worktrees are writable; build scripts can modify files inside their own worktree and consume CPU/memory up to configured limits.
- Git ref resolution/worktree management and submodule initialization run host `git` commands; submodule checkout forces `--checkout` and denies `ext`/`file` protocols.
- Java `jar`/`javap` and ASM bytecode indexing run on the host against artifacts produced in containers (they parse data rather than executing project code, but they are not sandboxed).
- Baseline and candidate run in separate containers/worktrees, but the shared Docker cache/home directory (`cacheRoot`) can be poisoned across refs. For customer-hosted or multi-tenant use, use per-ref cache directories or a read-only seeded cache.
- `runtime.data.reset: "shared"` intentionally carries baseline seed/migration state into the candidate run; use `"per-ref"` when candidate isolation matters more than upgrade-in-place database behavior.
- The GitHub Action reads a configured `relink.config.json` from the PR base ref by default; the file must exist there and a PR cannot weaken probes or policy by editing the config in the candidate ref.
- With `network: "registry"`, Docker's shared default bridge allows concurrent containers on the same host to reach each other; use per-run networks for multi-tenant hosts.
- A host `SIGKILL` can leave labeled containers behind; there is no cross-run orphan reaper yet.
- Local dependency processes depend on process-group kill behavior and are not sandboxed. Auto-config blocks sandbox-only database commands when `executor: local` is selected.
- Secrets are redacted from logs/evidence, but command logs and artifacts may still contain sensitive project output; treat evidence as customer data.
- A flaky test or probe can look like a regression unless `verification.noiseBaseline` / `--noise-baseline` is enabled. When enabled, baseline-vs-baseline noise is reported as `TEST_INSTABILITY` and `INCONCLUSIVE`. The Maven deep engine does not perform the repeat yet and reports an explicit stability coverage gap.
- Not supported yet: React/Playwright browser flows, React Native/Flutter, deep FastAPI/Django model support, Gradle resolved-dependency/bytecode-linkage depth, real Spring Boot DB/auth fixture orchestration, and lockfile transitive diffs.
- Maven runtime commands configured via `runtime.command` use the staged lifecycle; without one, Maven falls back to legacy auto-detected JVM boot and does not record the same stage model.
- Maven deep verification uses configured `commands.build`/`commands.test` when supplied, otherwise `mvn test`; `commands.env` is passed to Maven/setup commands and a local `mvnw` wrapper is detected. Deep Java analysis still runs host-side `jar`/`javap`/ASM helpers against container artifacts.

Report security issues privately via GitHub security advisories:
https://github.com/Aparajith24/ReLink/security/advisories/new - do not open public issues for vulnerabilities. Include affected commit/version, reproduction and impact; redact secrets/logs.
