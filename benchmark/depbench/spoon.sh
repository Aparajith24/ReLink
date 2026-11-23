#!/usr/bin/env bash
# Reproduces the three states for INRIA/spoon PR #6087 (DepBench case).
set -uo pipefail

DEST="${1:-$HOME/relink-bench/spoon}"
BASE=fa61deb93361c2a665917e3669223bba97541f4d
HEAD=0cd9ff5dd7c9c4acf17cacfd2326099b50caac8f
REPO=https://github.com/INRIA/spoon.git

mkdir -p "$DEST"
if [ ! -d "$DEST/.git" ]; then
  git -C "$DEST" init -q
  git -C "$DEST" remote add origin "$REPO"
fi
git -C "$DEST" fetch -q --depth 1 origin "$BASE"
git -C "$DEST" fetch -q --depth 1 origin "$HEAD"

compile() {
  ( cd "$DEST" && mvn -q -B -DskipTests clean test-compile >/tmp/spoon-state.log 2>&1 )
}

report() {
  local name="$1"
  if compile; then echo "$name: PASS"; else
    echo "$name: FAIL"
    grep -m1 -E "cannot find symbol|COMPILATION ERROR" /tmp/spoon-state.log | cut -c1-160
  fi
}

git -C "$DEST" checkout -qf "$BASE"
report "baseline"

git -C "$DEST" checkout -qf "$BASE"
python3 - "$DEST/pom.xml" <<'PY'
import sys
p = sys.argv[1]
s = open(p).read()
s = s.replace("<version>3.39.0</version>", "<version>3.40.0</version>", 1)
open(p, "w").write(s)
PY
grep -q "<version>3.40.0</version>" "$DEST/pom.xml" || { echo "upgrade-only: pom bump missing"; exit 1; }
report "upgrade-only"

git -C "$DEST" checkout -qf "$HEAD"
report "repaired"
