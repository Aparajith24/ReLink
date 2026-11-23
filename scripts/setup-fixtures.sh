#!/usr/bin/env bash
# Installs the synthetic Maven fixtures used by the controlled-regression experiments.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
for project in child-lib-1.0 child-lib-2.0 parent-lib-1.0 parent-lib-1.1; do
  mvn -q -B -f "$ROOT/benchmark/fixtures/$project/pom.xml" install -DskipTests
done
echo "installed com.example.eval:{child-lib:1.0,child-lib:2.0,parent-lib:1.0,parent-lib:1.1}"
