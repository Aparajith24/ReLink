FROM python:3.12-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends build-essential ca-certificates curl git procps netcat-openbsd \
  && rm -rf /var/lib/apt/lists/* \
  && pip install --no-cache-dir pytest flask fastapi uvicorn

WORKDIR /workspace
