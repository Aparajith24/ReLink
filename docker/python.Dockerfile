ARG PYTHON_VERSION=3.12
FROM python:${PYTHON_VERSION}-slim

ARG MONGODB_VERSION=8.0.5
RUN apt-get update \
  && apt-get install -y --no-install-recommends build-essential ca-certificates curl git procps netcat-openbsd postgresql redis-server mariadb-server libpq-dev libcurl4 libssl3 libsasl2-2 libnss-wrapper tar \
  && rm -rf /var/lib/apt/lists/* \
  && pip install --no-cache-dir pytest flask fastapi uvicorn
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
