#!/usr/bin/env bash
# Provisions the benchmark: pinned repository clones plus controlled eval branches.
# Usage: bash scripts/benchmark-setup.sh
# Env:   BUMPPROOF_TEST_ROOT (default ~/bumpproof-evaluation/test)
#        BP_SETUP_REPOS     (space separated subset of repo names)
set -euo pipefail

DEST="${BUMPPROOF_TEST_ROOT:-$HOME/bumpproof-evaluation/test}"
REPOS="${BP_SETUP_REPOS:-TestingRepository spring-petclinic jhipster-sample-app}"
mkdir -p "$DEST"

want() { [[ " $REPOS " == *" $1 "* ]]; }

fetch_pinned() {
  local name="$1" url="$2" sha="$3"
  local dir="$DEST/$name"
  if [ ! -d "$dir/.git" ]; then
    mkdir -p "$dir"
    git -C "$dir" init -q
    git -C "$dir" remote add origin "$url"
  fi
  if ! git -C "$dir" fetch -q --depth 1 origin "$sha" 2>/dev/null; then
    git -C "$dir" fetch -q origin "$sha"
  fi
  git -C "$dir" checkout -q -B main FETCH_HEAD
  echo "$name @ $(git -C "$dir" rev-parse --short HEAD)"
}

add_dep() {
  python3 - "$1" "$2" "$3" <<'PY'
import sys
pom, artifact, version = sys.argv[1:4]
s = open(pom).read()
dep = f'''
        <dependency>
            <groupId>com.example.eval</groupId>
            <artifactId>{artifact}</artifactId>
            <version>{version}</version>
        </dependency>
'''
marker = '</dependencyManagement>'
if marker in s:
    head, tail = s.split(marker, 1)
    idx = tail.index('<dependencies>') + len('<dependencies>')
    s = head + marker + tail[:idx] + dep + tail[idx:]
else:
    idx = s.index('<dependencies>') + len('<dependencies>')
    s = s[:idx] + dep + s[idx:]
open(pom, 'w').write(s)
PY
}

commit() { # dir message paths...
  local dir="$1" msg="$2"; shift 2
  git -C "$dir" add "$@"
  git -C "$dir" commit -q --no-verify -m "$msg"
}

# --- TestingRepository -------------------------------------------------------
setup_testingrepository() {
  local dir="$DEST/TestingRepository"
  fetch_pinned TestingRepository https://github.com/PotatoDoge/TestingRepository.git 009ef1e45fb91d087c6a1a1bc1195a2431cae4ba
  local ctl="$dir/src/main/java/com/testingrepository/controller/InvoiceFormatController.java"

  git -C "$dir" checkout -q -B eval/regression-ok main
  add_dep "$dir/pom.xml" parent-lib 1.0
  cat > "$ctl" <<'JAVA'
package com.testingrepository.controller;

import com.example.eval.parent.InvoiceFormatter;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class InvoiceFormatController {

    @GetMapping("/api/invoices/format")
    public String format() {
        return new InvoiceFormatter().format("Acme Corp", 250000);
    }
}
JAVA
  commit "$dir" "eval: add invoice formatter endpoint (parent-lib 1.0)" pom.xml \
    src/main/java/com/testingrepository/controller/InvoiceFormatController.java

  git -C "$dir" checkout -q -B eval/regression-broken main
  add_dep "$dir/pom.xml" parent-lib 1.0
  cat > "$ctl" <<'JAVA'
package com.testingrepository.controller;

import com.example.eval.parent.InvoiceFormatter;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class InvoiceFormatController {

    @GetMapping("/api/invoices/format")
    public String format() {
        return new InvoiceFormatter().format("Acme Corp", 250000);
    }
}
JAVA
  add_dep "$dir/pom.xml" child-lib 2.0
  commit "$dir" "eval: force transitive child-lib 2.0 (binary-incompatible)" pom.xml \
    src/main/java/com/testingrepository/controller/InvoiceFormatController.java

  git -C "$dir" checkout -q -B eval/regression-fixed eval/regression-broken
  python3 - "$dir/pom.xml" <<'PY'
import sys
p = sys.argv[1]; s = open(p).read()
s = s.replace('<artifactId>parent-lib</artifactId>\n            <version>1.0</version>',
              '<artifactId>parent-lib</artifactId>\n            <version>1.1</version>', 1)
open(p, 'w').write(s)
PY
  commit "$dir" "eval: upgrade parent-lib 1.1 (compatible with child-lib 2.0)" pom.xml

  git -C "$dir" checkout -q -B eval/ordinary-upgrade main
  python3 - "$dir/pom.xml" <<'PY'
import sys
p = sys.argv[1]; s = open(p).read()
s = s.replace('<version>5.14.2</version>', '<version>5.15.2</version>', 1)
open(p, 'w').write(s)
PY
  commit "$dir" "eval: ordinary dependency upgrade mockito-core 5.14.2 -> 5.15.2 (test scope)" pom.xml

  git -C "$dir" checkout -q -B eval/preexisting-ok eval/regression-ok
  python3 - "$ctl" <<'PY'
import re, sys
p = sys.argv[1]; s = open(p).read()
s = re.sub(r'\n(\s*)return new InvoiceFormatter\(\)\.format',
           lambda m: '\n' + m.group(1) + 'if (Boolean.TRUE) { throw new IllegalStateException("pre-existing formatter failure"); }\n' + m.group(1) + 'return new InvoiceFormatter().format',
           s, count=1)
open(p, 'w').write(s)
PY
  commit "$dir" "eval: pre-existing formatter failure" \
    src/main/java/com/testingrepository/controller/InvoiceFormatController.java

  git -C "$dir" checkout -q -B eval/preexisting-broken eval/preexisting-ok
  add_dep "$dir/pom.xml" child-lib 2.0
  commit "$dir" "eval: pre-existing failure plus child-lib 2.0" pom.xml
  git -C "$dir" checkout -q main
  echo "TestingRepository branches ready"
}

# --- Spring PetClinic --------------------------------------------------------
setup_petclinic() {
  local dir="$DEST/spring-petclinic"
  fetch_pinned spring-petclinic https://github.com/spring-projects/spring-petclinic.git 500158f732419217507c7656904b8e6aa1bcc0d6
  local ctl="$dir/src/main/java/org/springframework/samples/petclinic/owner/InvoiceFormatController.java"
  local pkg="org/springframework/samples/petclinic/owner"

  for variant in ok broken; do
    local base="main"
    [ "$variant" = "broken" ] && base="eval/regression-ok"
    git -C "$dir" checkout -q -B "eval/regression-$variant" "$base"
    if [ "$variant" = "ok" ]; then
      add_dep "$dir/pom.xml" parent-lib 1.0
    fi
    mkdir -p "$(dirname "$ctl")"
    cat > "$ctl" <<'JAVA'
package org.springframework.samples.petclinic.owner;

import com.example.eval.parent.InvoiceFormatter;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class InvoiceFormatController {

    @GetMapping("/api/invoices/format")
    public String format() {
        return new InvoiceFormatter().format("Acme Corp", 250000);
    }
}
JAVA
    if [ "$variant" = "broken" ]; then
      add_dep "$dir/pom.xml" child-lib 2.0
    fi
    mvn -q -B -f "$dir/pom.xml" spring-javaformat:apply >/dev/null 2>&1 || true
    commit "$dir" "eval: regression-$variant (parent-lib 1.0${variant:+, child-lib 2.0})" pom.xml \
      "src/main/java/$pkg/InvoiceFormatController.java"
  done

  git -C "$dir" checkout -q -B eval/regression-fixed eval/regression-broken
  python3 - "$dir/pom.xml" <<'PY'
import sys
p = sys.argv[1]; s = open(p).read()
s = s.replace('<artifactId>parent-lib</artifactId>\n            <version>1.0</version>',
              '<artifactId>parent-lib</artifactId>\n            <version>1.1</version>', 1)
open(p, 'w').write(s)
PY
  commit "$dir" "eval: upgrade parent-lib 1.1" pom.xml

  git -C "$dir" checkout -q -B eval/ordinary-upgrade eval/regression-ok
  python3 - "$dir/pom.xml" <<'PY'
import sys
p = sys.argv[1]; s = open(p).read()
s = s.replace('<artifactId>parent-lib</artifactId>\n            <version>1.0</version>',
              '<artifactId>parent-lib</artifactId>\n            <version>1.1</version>', 1)
open(p, 'w').write(s)
PY
  commit "$dir" "eval: ordinary compatible upgrade parent-lib 1.1" pom.xml

  git -C "$dir" checkout -q -B eval/preexisting-ok eval/regression-ok
  python3 - "$ctl" <<'PY'
import re, sys
p = sys.argv[1]; s = open(p).read()
s = re.sub(r'\n(\s*)return new InvoiceFormatter\(\)\.format',
           lambda m: '\n' + m.group(1) + 'if (Boolean.TRUE) { throw new IllegalStateException("pre-existing formatter failure"); }\n' + m.group(1) + 'return new InvoiceFormatter().format',
           s, count=1)
open(p, 'w').write(s)
PY
  mvn -q -B -f "$dir/pom.xml" spring-javaformat:apply >/dev/null 2>&1 || true
  commit "$dir" "eval: pre-existing formatter failure" "src/main/java/$pkg/InvoiceFormatController.java"

  git -C "$dir" checkout -q -B eval/preexisting-broken eval/preexisting-ok
  add_dep "$dir/pom.xml" child-lib 2.0
  commit "$dir" "eval: pre-existing failure plus child-lib 2.0" pom.xml
  git -C "$dir" checkout -q main
  echo "spring-petclinic branches ready"
}

# --- JHipster ---------------------------------------------------------------
setup_jhipster() {
  local dir="$DEST/jhipster-sample-app"
  fetch_pinned jhipster-sample-app https://github.com/jhipster/jhipster-sample-app.git 6b000b5d23a36c45e01472471b84a44fa2464044
  local ctl="$dir/src/main/java/io/github/jhipster/sample/web/rest/InvoiceFormatResource.java"
  local sec="$dir/src/main/java/io/github/jhipster/sample/config/SecurityConfiguration.java"

  for variant in ok broken; do
    local base="main"
    [ "$variant" = "broken" ] && base="eval/regression-ok"
    git -C "$dir" checkout -q -B "eval/regression-$variant" "$base"
    add_dep "$dir/pom.xml" parent-lib 1.0
    python3 - "$sec" <<'PY'
import sys
p = sys.argv[1]; s = open(p).read()
needle = '                    .requestMatchers("/swagger-ui/**").permitAll()\n'
if '/api/eval/**' not in s and needle in s:
    s = s.replace(needle, needle + '                    .requestMatchers("/api/eval/**").permitAll()\n', 1)
open(p, 'w').write(s)
PY
    mkdir -p "$(dirname "$ctl")"
    cat > "$ctl" <<'JAVA'
package io.github.jhipster.sample.web.rest;

import com.example.eval.parent.InvoiceFormatter;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class InvoiceFormatResource {

    @GetMapping("/api/eval/invoice-format")
    public String format() {
        return new InvoiceFormatter().format("Acme Corp", 250000);
    }
}
JAVA
    if [ "$variant" = "broken" ]; then
      add_dep "$dir/pom.xml" child-lib 2.0
    fi
    commit "$dir" "eval: regression-$variant (parent-lib 1.0${variant:+, child-lib 2.0})" pom.xml \
      src/main/java/io/github/jhipster/sample/config/SecurityConfiguration.java \
      src/main/java/io/github/jhipster/sample/web/rest/InvoiceFormatResource.java
  done

  git -C "$dir" checkout -q -B eval/regression-fixed eval/regression-broken
  python3 - "$dir/pom.xml" <<'PY'
import sys
p = sys.argv[1]; s = open(p).read()
s = s.replace('<artifactId>parent-lib</artifactId>\n            <version>1.0</version>',
              '<artifactId>parent-lib</artifactId>\n            <version>1.1</version>', 1)
open(p, 'w').write(s)
PY
  commit "$dir" "eval: upgrade parent-lib 1.1" pom.xml

  git -C "$dir" checkout -q -B eval/ordinary-upgrade eval/regression-ok
  python3 - "$dir/pom.xml" <<'PY'
import sys
p = sys.argv[1]; s = open(p).read()
s = s.replace('<artifactId>parent-lib</artifactId>\n            <version>1.0</version>',
              '<artifactId>parent-lib</artifactId>\n            <version>1.1</version>', 1)
open(p, 'w').write(s)
PY
  commit "$dir" "eval: ordinary compatible upgrade parent-lib 1.1" pom.xml

  git -C "$dir" checkout -q -B eval/preexisting-ok eval/regression-ok
  python3 - "$ctl" <<'PY'
import re, sys
p = sys.argv[1]; s = open(p).read()
s = re.sub(r'\n(\s*)return new InvoiceFormatter\(\)\.format',
           lambda m: '\n' + m.group(1) + 'if (Boolean.TRUE) { throw new IllegalStateException("pre-existing formatter failure"); }\n' + m.group(1) + 'return new InvoiceFormatter().format',
           s, count=1)
open(p, 'w').write(s)
PY
  commit "$dir" "eval: pre-existing formatter failure" "src/main/java/io/github/jhipster/sample/web/rest/InvoiceFormatResource.java"

  git -C "$dir" checkout -q -B eval/preexisting-broken eval/preexisting-ok
  add_dep "$dir/pom.xml" child-lib 2.0
  commit "$dir" "eval: pre-existing failure plus child-lib 2.0" pom.xml
  git -C "$dir" checkout -q main
  echo "jhipster-sample-app branches ready"
}

want TestingRepository && setup_testingrepository
want spring-petclinic && setup_petclinic
want jhipster-sample-app && setup_jhipster
echo "benchmark setup complete under $DEST"
