FROM oven/bun:1.4 AS build
WORKDIR /src
COPY src ./src
COPY scripts/postbuild-npm.mjs ./scripts/postbuild-npm.mjs
RUN bun build src/cli.ts --target=node --format=esm --outfile=dist/cli.js \
  && bun scripts/postbuild-npm.mjs

FROM maven:3.9-eclipse-temurin-21
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git nodejs \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /relink
COPY --from=build /src/dist ./dist
COPY java-service ./java-service
COPY tools ./tools
RUN chmod +x /relink/dist/cli.js

ENTRYPOINT ["node", "/relink/dist/cli.js"]
CMD ["--demo", "--executor", "local"]
