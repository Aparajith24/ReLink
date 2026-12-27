FROM maven:3.9-eclipse-temurin-21

ARG GRADLE_VERSION=8.10.2

ARG MONGODB_VERSION=8.0.5
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl git procps netcat-openbsd unzip postgresql redis-server mariadb-server libcurl4 libssl3 libsasl2-2 libnss-wrapper tar \
  && rm -rf /var/lib/apt/lists/* \
  && curl -fsSL -o /tmp/gradle.zip "https://services.gradle.org/distributions/gradle-${GRADLE_VERSION}-bin.zip" \
  && unzip -q /tmp/gradle.zip -d /opt \
  && ln -s "/opt/gradle-${GRADLE_VERSION}/bin/gradle" /usr/local/bin/gradle \
  && rm /tmp/gradle.zip \
  && gradle --version >/dev/null
RUN set -eux; \
    ARCH="$(uname -m)"; \
    case "$ARCH" in x86_64) MONGO_ARCH=x86_64 ;; aarch64|arm64) MONGO_ARCH=aarch64 ;; *) echo "unsupported arch $ARCH" >&2; exit 1 ;; esac; \
    curl -fsSL "https://fastdl.mongodb.org/linux/mongodb-linux-${MONGO_ARCH}-ubuntu2204-${MONGODB_VERSION}.tgz" -o /tmp/mongodb.tgz; \
    tar -xzf /tmp/mongodb.tgz -C /opt; \
    mv "/opt/mongodb-linux-${MONGO_ARCH}-ubuntu2204-${MONGODB_VERSION}" /opt/mongodb; \
    ln -s /opt/mongodb/bin/mongod /usr/local/bin/mongod; \
    rm /tmp/mongodb.tgz; \
    mongod --version | head -1
COPY docker/relink-postgres.sh /usr/local/bin/relink-postgres
COPY docker/relink-mysql.sh /usr/local/bin/relink-mysql
COPY docker/relink-mongod.sh /usr/local/bin/relink-mongod
RUN chmod +x /usr/local/bin/relink-postgres /usr/local/bin/relink-mysql /usr/local/bin/relink-mongod

WORKDIR /workspace
