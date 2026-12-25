ARG PYTHON_VERSION=3.12
FROM python:${PYTHON_VERSION}-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends build-essential ca-certificates curl git procps netcat-openbsd postgresql redis-server libpq-dev libnss-wrapper \
  && rm -rf /var/lib/apt/lists/* \
  && pip install --no-cache-dir pytest flask fastapi uvicorn
COPY docker/relink-postgres.sh /usr/local/bin/relink-postgres
RUN chmod +x /usr/local/bin/relink-postgres

WORKDIR /workspace
