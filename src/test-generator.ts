import { CallSite } from "./java-source-analyzer.js";

function javaStringLiteral(value: string): string {
  return `"${value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n")
    .replace(/\t/g, "\\t")}"`;
}

function callExpression(site: CallSite, argLiteral: string): string {
  return `${site.simpleClassName}.${site.methodName}(${argLiteral})`;
}

function javaPackage(sourceDirPrefix: string): string {
  return sourceDirPrefix;
}

/**
 * Generates a JUnit 5 probe test that executes an uncovered call site and records
 * its real baseline output to `target/upgrade-probe/<method>.txt`.
 */
export function generateProbeTest(site: CallSite): { className: string; source: string } {
  const className = `GeneratedUpgradeProbe_${site.methodName}Test`;
  const arg = javaStringLiteral(site.jsonInput ?? "{}");

  const source = `package ${javaPackage(site.className.slice(0, site.className.lastIndexOf(".")))};

import org.junit.jupiter.api.Test;
import java.nio.file.Files;
import java.nio.file.Path;

public class ${className} {
    @Test
    void captureBaselineOutput() throws Exception {
        Object result = ${callExpression(site, arg)};
        Path dir = Path.of("target", "upgrade-probe");
        Files.createDirectories(dir);
        Files.writeString(dir.resolve(${javaStringLiteral(`${site.methodName}.txt`)}), String.valueOf(result));
    }
}
`;

  return { className, source };
}

/**
 * Generates a JUnit 5 regression test asserting the call site still produces the
 * baseline output recorded before the dependency upgrade.
 */
export function generateRegressionTest(
  site: CallSite,
  goldenValue: string
): { className: string; source: string } {
  const className = `GeneratedUpgradeRegression_${site.methodName}Test`;
  const arg = javaStringLiteral(site.jsonInput ?? "{}");
  const assertionMessage = `Behavior changed for ${site.className}#${site.methodName} after dependency upgrade`;

  const source = `package ${javaPackage(site.className.slice(0, site.className.lastIndexOf(".")))};

import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.assertEquals;

public class ${className} {
    @Test
    void matchesBaselineOutput() throws Exception {
        Object actual = ${callExpression(site, arg)};
        assertEquals(${javaStringLiteral(goldenValue)}, String.valueOf(actual), ${javaStringLiteral(assertionMessage)});
    }
}
`;

  return { className, source };
}
