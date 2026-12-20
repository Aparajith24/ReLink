FROM node:22-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends build-essential ca-certificates curl git procps netcat-openbsd \
  && rm -rf /var/lib/apt/lists/* \
  && corepack enable

WORKDIR /workspace
