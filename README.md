# Maven Upgrade Verifier (Prototype)

A Git-based dependency-upgrade verification engine for Java/Maven services.

When Snyk, Dependabot, or Renovate opens a dependency-upgrade branch, `maven-upgrade-verifier` checks out the **Baseline** Git ref and **Candidate** Git ref into isolated `git worktree` environments, diffs `mvn dependency:tree`, inspects bytecode binary linkage across direct and transitive JARs via `javap`, boots both Java service versions, and executes declarative HTTP smoke checks (`verify.config.json`) to catch runtime regressions that `mvn test` misses.

---

## Quick Start

### Prerequisites
- **Java 21+** (`java`, `javap`, `jar` on `PATH`)
- **Apache Maven 3.9+** (`mvn` on `PATH`)
- **Bun 1.1+** (or Node.js 22+)

### Run the SnakeYAML (`CVE-2022-1471`) Verification Demo

```bash
bun run verify
```

Or pass explicit Git refs and project path:

```bash
bun run src/cli.ts \
  --project java-service \
  --base main \
  --candidate snyk/upgrade-snakeyaml-2.2 \
  --remediated fix/upgrade-jackson-yaml-2.15.4
```

---

## What the Demo Reproduces

The repository includes three real Git branches demonstrating a classic transitive binary-incompatibility failure:

1. **`main` (Baseline):**
   - `java-service/pom.xml` depends on `com.fasterxml.jackson.dataformat:jackson-dataformat-yaml:2.13.4`, which transitively resolves `org.yaml:snakeyaml:1.31` (affected by `CVE-2022-1471`).
   - `mvn test` passes and all 3 HTTP smoke checks (`GET /health`, `POST /api/invoices`, `POST /api/invoices/export-yaml`) return `HTTP 200`.
2. **`snyk/upgrade-snakeyaml-2.2` (Candidate Snyk Transitive Bump):**
   - Overrides `org.yaml:snakeyaml` to `2.2` in `<dependencyManagement>` to remediate `CVE-2022-1471`.
   - **`mvn test` passes green** because `javac` only compiles application sources against `jackson-dataformat-yaml:2.13.4` and existing unit tests only cover JSON invoice creation.
   - **Caught by Verifier:**
     - **Static Bytecode Scan (`jar tf` + `javap -c/-s`):** Detects that `YAMLParser` in `jackson-dataformat-yaml-2.13.4.jar` calls `org.yaml.snakeyaml.parser.ParserImpl.<init>(StreamReader)V`, which was deleted in `snakeyaml-2.2.jar`.
     - **Runtime Smoke Check:** `POST /api/invoices/export-yaml` fails with `HTTP 500 java.lang.NoSuchMethodError`.
3. **`fix/upgrade-jackson-yaml-2.15.4` (Remediated Branch):**
   - Upgrades parent direct dependency `jackson-dataformat-yaml` to `2.15.4` alongside `snakeyaml:2.2`.
   - `mvn test` passes, 0 `javap` linkage errors remain, and all 3 live HTTP checks return `HTTP 200`.

---

## Configuring Verification for a Java Service (`verify.config.json`)

Place a `verify.config.json` file in your Maven service directory:

```json
{
  "projectName": "invoicing-service",
  "mavenTestCommand": ["mvn", "test", "-q"],
  "service": {
    "mainClass": "com.example.invoicing.InvoiceServer",
    "readinessStdoutPattern": "READY_ON_PORT:",
    "startupTimeoutMs": 8000
  },
  "httpSmokeChecks": [
    {
      "name": "Application Startup & Health",
      "method": "GET",
      "path": "/health",
      "expectedStatus": 200
    }
  ]
}
```

---

## What Works Today vs. Current Limitations

### What Works Today
- **Real Git Worktree Isolation:** Checks out arbitrary `--base` and `--candidate` Git branches/commits into isolated temporary worktrees (`git worktree add --detach`) and cleans them up after execution.
- **Dynamic Maven Tree Diffing:** Parses `mvn dependency:tree` across Baseline and Candidate refs to identify direct and transitive version changes and their parent artifacts without hardcoded coordinates.
- **Whole-JAR Bytecode Linkage Scanning:** Lists all `.class` files in parent JARs (`jar tf`), disassembles method invocations (`javap -c`), and verifies method/constructor descriptors against upgraded transitive JARs (`javap -s`).
- **Configurable Runtime Smoke Execution:** Boots the Java service from each Git worktree and compares HTTP check results defined in `verify.config.json`.

### Current Limitations (Not Built Yet)
- **Single-Module Maven Projects Only:** Does not yet resolve multi-module Maven reactor builds (`pom.xml` with `<modules>`).
- **Direct Parent → Child JAR Depth:** Bytecode linkage scanning currently checks direct parent JARs against their upgraded child JARs; it does not yet walk 3+ hop transitive chains or use JaCoCo runtime coverage to auto-select JUnit tests.
- **No Automated AI Patch Generation:** Reports the broken bytecode signature and runtime stack trace for human review; does not autonomously query Maven Central or edit `pom.xml` to open fix PRs.
- **Local Process Execution:** Boots the JVM directly on localhost ports rather than building Docker images or starting Testcontainers dependencies.
