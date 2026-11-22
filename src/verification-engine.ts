import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  MavenDependencyAdapter,
  MavenNode,
  UpgradeImpactReport,
} from "./maven-adapter.js";

export type PomConfigurationMode = "baseline" | "snyk-candidate" | "remediated";

export interface HttpFlowCheckResult {
  flowName: string;
  endpoint: string;
  httpStatus: number;
  passed: boolean;
  errorType?: string;
  errorMessage?: string;
}

export interface EnvironmentExecutionResult {
  mode: PomConfigurationMode;
  mavenCompileAndUnitTestPassed: boolean;
  dependencyGraph: MavenNode[];
  httpFlowResults: HttpFlowCheckResult[];
}

/**
 * Orchestrates Baseline vs. Candidate builds, JVM service startup,
 * and live HTTP flow execution against the running Java 21 service.
 */
export class JavaUpgradeVerificationEngine {
  private adapter: MavenDependencyAdapter;

  constructor(private projectDir: string) {
    this.adapter = new MavenDependencyAdapter(projectDir);
  }

  writePomForMode(mode: PomConfigurationMode): void {
    const jacksonYamlVersion = mode === "remediated" ? "2.15.4" : "2.13.4";
    const dependencyManagementBlock =
      mode === "snyk-candidate" || mode === "remediated"
        ? `<dependencyManagement>
        <dependencies>
            <!-- Snyk Security Fix for CVE-2022-1471: upgrade transitive org.yaml:snakeyaml to 2.2 -->
            <dependency>
                <groupId>org.yaml</groupId>
                <artifactId>snakeyaml</artifactId>
                <version>2.2</version>
            </dependency>
        </dependencies>
    </dependencyManagement>`
        : "<!-- Baseline: no transitive override -->";

    const pomXml = `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 http://maven.apache.org/xsd/maven-4.0.0.xsd">
    <modelVersion>4.0.0</modelVersion>

    <groupId>com.example</groupId>
    <artifactId>invoicing-service</artifactId>
    <version>1.0.0-SNAPSHOT</version>

    <properties>
        <maven.compiler.source>21</maven.compiler.source>
        <maven.compiler.target>21</maven.compiler.target>
        <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
        <jackson.yaml.version>${jacksonYamlVersion}</jackson.yaml.version>
    </properties>

    ${dependencyManagementBlock}

    <dependencies>
        <dependency>
            <groupId>com.fasterxml.jackson.core</groupId>
            <artifactId>jackson-databind</artifactId>
            <version>2.15.4</version>
        </dependency>

        <dependency>
            <groupId>com.fasterxml.jackson.dataformat</groupId>
            <artifactId>jackson-dataformat-yaml</artifactId>
            <version>\${jackson.yaml.version}</version>
        </dependency>

        <dependency>
            <groupId>org.junit.jupiter</groupId>
            <artifactId>junit-jupiter</artifactId>
            <version>5.10.2</version>
            <scope>test</scope>
        </dependency>
    </dependencies>

    <build>
        <plugins>
            <plugin>
                <groupId>org.apache.maven.plugins</groupId>
                <artifactId>maven-surefire-plugin</artifactId>
                <version>3.2.5</version>
            </plugin>
        </plugins>
    </build>
</project>
`;

    fs.writeFileSync(path.join(this.projectDir, "pom.xml"), pomXml, "utf8");
  }

  /**
   * Builds the Maven project, runs existing JUnit tests (`mvn test`),
   * boots the live Java 21 HTTP service, and executes the HTTP flow checks.
   */
  async executeEnvironment(
    mode: PomConfigurationMode,
    port: number
  ): Promise<EnvironmentExecutionResult> {
    this.writePomForMode(mode);
    const pomFile = path.join(this.projectDir, "pom.xml");

    // 1. Run `mvn test-compile test` (normal CI build + unit tests)
    let mavenCompileAndUnitTestPassed = false;
    try {
      execFileSync("mvn", ["-f", pomFile, "test", "-q"], { stdio: "pipe" });
      mavenCompileAndUnitTestPassed = true;
    } catch {
      mavenCompileAndUnitTestPassed = false;
    }

    // 2. Resolve Maven dependency tree
    const dependencyGraph = this.adapter.resolveDependencyGraph();

    // 3. Build runtime classpath string via `mvn dependency:build-classpath`
    const cpFile = path.join(this.projectDir, "target", "classpath.txt");
    execFileSync(
      "mvn",
      ["-f", pomFile, "dependency:build-classpath", `-Dmdep.outputFile=${cpFile}`, "-q"],
      { stdio: "pipe" }
    );
    const depsClasspath = fs.readFileSync(cpFile, "utf8").trim();
    const classesDir = path.join(this.projectDir, "target", "classes");
    const fullClasspath = `${classesDir}:${depsClasspath}`;

    // 4. Boot the real Java 21 InvoiceServer on `port`
    const jvmProc = spawn(
      "java",
      ["-cp", fullClasspath, "com.example.invoicing.InvoiceServer", String(port)],
      { stdio: ["ignore", "pipe", "pipe"] }
    );

    try {
      const { promise: readyPromise, resolve, reject } = Promise.withResolvers<void>();
      const timeout = setTimeout(() => reject(new Error("JVM startup timeout")), 8000);
      jvmProc.stdout.on("data", (chunk: Buffer) => {
        if (chunk.toString("utf8").includes(`READY_ON_PORT:${port}`)) {
          clearTimeout(timeout);
          resolve();
        }
      });
      jvmProc.on("exit", (code) => {
        clearTimeout(timeout);
        reject(new Error(`JVM exited prematurely with code ${code}`));
      });
      await readyPromise;

      const baseUrl = `http://127.0.0.1:${port}`;
      const httpFlowResults: HttpFlowCheckResult[] = [];

      // Check 1: Application Startup & Health Endpoint
      const healthRes = await fetch(`${baseUrl}/health`);
      httpFlowResults.push({
        flowName: "Application Startup & Health",
        endpoint: "GET /health",
        httpStatus: healthRes.status,
        passed: healthRes.status === 200,
      });

      // Check 2: Create Invoice (JSON flow via jackson-databind)
      const createRes = await fetch(`${baseUrl}/api/invoices`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ customer: "Acme Corp", amountCents: 250000 }),
      });
      httpFlowResults.push({
        flowName: "Create Invoice (JSON)",
        endpoint: "POST /api/invoices",
        httpStatus: createRes.status,
        passed: createRes.status === 200,
      });

      // Check 3: Export Invoice YAML (exercises jackson-dataformat-yaml -> transitive org.yaml:snakeyaml)
      const yamlRes = await fetch(`${baseUrl}/api/invoices/export-yaml`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ customer: "Acme Corp", amountCents: 250000 }),
      });

      if (yamlRes.status === 200) {
        httpFlowResults.push({
          flowName: "Export Invoice YAML",
          endpoint: "POST /api/invoices/export-yaml",
          httpStatus: 200,
          passed: true,
        });
      } else {
        const errJson = (await yamlRes.json()) as {
          error?: string;
          message?: string;
          stackTrace?: string;
        };
        httpFlowResults.push({
          flowName: "Export Invoice YAML",
          endpoint: "POST /api/invoices/export-yaml",
          httpStatus: yamlRes.status,
          passed: false,
          errorType: errJson.error,
          errorMessage: errJson.stackTrace ?? errJson.message,
        });
      }

      return {
        mode,
        mavenCompileAndUnitTestPassed,
        dependencyGraph,
        httpFlowResults,
      };
    } finally {
      jvmProc.kill("SIGKILL");
    }
  }

  computeUpgradeImpact(
    baseline: EnvironmentExecutionResult,
    candidate: EnvironmentExecutionResult
  ): UpgradeImpactReport {
    return this.adapter.analyzeTransitiveUpgradeImpact(
      baseline.dependencyGraph,
      candidate.dependencyGraph,
      "org.yaml",
      "snakeyaml"
    );
  }
}
