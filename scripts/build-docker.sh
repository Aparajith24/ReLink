#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
docker build -f docker/node.Dockerfile -t relink-sandbox-node:0.1.0 .
docker build -f docker/python.Dockerfile -t relink-sandbox-python:0.1.0 .
docker build -f docker/java.Dockerfile -t relink-sandbox-java:0.1.0 .
echo "built relink-sandbox-{node,python,java}:0.1.0"
