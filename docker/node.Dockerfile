FROM node:22-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends build-essential ca-certificates curl git procps netcat-openbsd postgresql redis-server libnss-wrapper \
  && rm -rf /var/lib/apt/lists/* \
  && corepack enable
COPY docker/relink-postgres.sh /usr/local/bin/relink-postgres
RUN chmod +x /usr/local/bin/relink-postgres

WORKDIR /workspace
