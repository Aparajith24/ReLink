FROM maven:3.9-eclipse-temurin-21

ARG GRADLE_VERSION=8.10.2

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl git procps netcat-openbsd unzip postgresql redis-server libnss-wrapper \
  && rm -rf /var/lib/apt/lists/* \
  && curl -fsSL -o /tmp/gradle.zip "https://services.gradle.org/distributions/gradle-${GRADLE_VERSION}-bin.zip" \
  && unzip -q /tmp/gradle.zip -d /opt \
  && ln -s "/opt/gradle-${GRADLE_VERSION}/bin/gradle" /usr/local/bin/gradle \
  && rm /tmp/gradle.zip \
  && gradle --version >/dev/null
COPY docker/relink-postgres.sh /usr/local/bin/relink-postgres
RUN chmod +x /usr/local/bin/relink-postgres

WORKDIR /workspace
