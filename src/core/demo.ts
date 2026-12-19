import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Builds an ephemeral local git repository from the checked-in java-service
 * fixture with three refs: baseline main, Snyk-style broken override, repaired
 * Jackson upgrade. Used only for explicit --demo runs and controlled tests.
 */
export function createEphemeralDemoGitRepo(sourceProjectDir: string): string {
  if (!fs.existsSync(path.join(sourceProjectDir, "pom.xml"))) {
    throw new Error(
      `demo expects the Java fixture (java-service/pom.xml); not found at ${sourceProjectDir}`
    );
  }
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "relink-demo-repo-"));
  const destProject = path.join(tmpRepo, "java-service");
  fs.cpSync(sourceProjectDir, destProject, {
    recursive: true,
    filter: (src) => !src.includes(`${path.sep}target`),
  });

  const git = (...gitArgs: string[]) =>
    execFileSync("git", gitArgs, { cwd: tmpRepo, stdio: "pipe" });

  git("init", "-b", "main");
  git("config", "user.name", "Demo");
  git("config", "user.email", "demo@example.com");
  git("add", ".");
  git("commit", "-m", "Baseline: jackson-dataformat-yaml 2.13.4");

  git("checkout", "-b", "snyk/upgrade-snakeyaml-2.2");
  const pomPath = path.join(destProject, "pom.xml");
  const basePom = fs.readFileSync(pomPath, "utf8");
  const snykPom = basePom.replace(
    "</properties>",
    `</properties>\n\n    <dependencyManagement>\n        <dependencies>\n            <dependency>\n                <groupId>org.yaml</groupId>\n                <artifactId>snakeyaml</artifactId>\n                <version>2.2</version>\n            </dependency>\n        </dependencies>\n    </dependencyManagement>`
  );
  fs.writeFileSync(pomPath, snykPom, "utf8");
  git("commit", "-am", "fix(snyk): override transitive org.yaml:snakeyaml to 2.2");

  git("checkout", "-b", "fix/upgrade-jackson-yaml-2.15.4");
  const fixedPom = snykPom.replace(
    "<jackson.yaml.version>2.13.4</jackson.yaml.version>",
    "<jackson.yaml.version>2.15.4</jackson.yaml.version>"
  );
  fs.writeFileSync(pomPath, fixedPom, "utf8");
  git("commit", "-am", "fix(deps): upgrade parent jackson-dataformat-yaml to 2.15.4");
  git("checkout", "main");

  return tmpRepo;
}
