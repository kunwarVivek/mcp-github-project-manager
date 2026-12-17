# --- Builder stage ---
FROM node:26-slim AS builder

WORKDIR /app

# package.json + package-lock.json are copied first so the dependency layer
# is cached independently of the source tree. The repo also ships a
# pnpm-lock.yaml for contributors who prefer pnpm; both lockfiles are kept
# in sync, and CI verifies the build under both package managers.
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

COPY src/ ./src/
COPY ui/ ./ui/
COPY tsconfig.json tsconfig.build.json ./
COPY scripts/fix-imports.js ./scripts/

# Build TypeScript → ESM JavaScript with .js extension fixes
# (prebuild cleans, build runs tsc, postbuild chmods + fixes imports)
RUN npm run build

# --- Seed stage ---
# Dev dependencies, build/ and tsx are already in the builder stage. The seed
# CLI spawns `node build/bin.js` and drives it over stdio against the real
# GitHub API; it is never part of the runtime image.
# Build: docker build --target seed -t gpm-seed .
FROM builder AS seed

COPY scripts/seed ./scripts/seed/

# Same pinned uid as the runtime image. .seed holds run artifacts and is
# meant to be bind-mounted; the host directory must be writable by uid 10001.
# The server the seed spawns writes its cache and audit log like the runtime
# image does, so it gets the same writable directories.
RUN groupadd -r -g 10001 seeduser && useradd -r -u 10001 -g seeduser -m -d /home/seed seeduser \
    && mkdir /app/.seed /app/cache /app/audit \
    && chown seeduser:seeduser /app/.seed /app/cache /app/audit
ENV CACHE_DIRECTORY=/app/cache
# hadolint ignore=DL3064
ENV AUDIT_LOG_PATH=/app/audit/mutations.jsonl

ENV NODE_ENV=production
ENV NODE_OPTIONS="--no-warnings"
ENV HOME=/home/seed

USER seeduser

ENTRYPOINT ["node", "--import", "tsx", "scripts/seed/cli.ts"]
CMD ["run", "--tier", "smoke"]

# --- Seed with AI CLIs (opt-in) ---
# The seed image plus the Claude Code and Codex CLIs, so the seed's AI journeys
# can run with AI_MAIN_PROVIDER=claude-cli. HOME (/home/seed) is already
# writable by uid 10001; the CLIs keep their login state under it.
# Build: docker build --target seed-ai -t gpm-seed-ai .
FROM seed AS seed-ai
ARG CLAUDE_CODE_VERSION=latest
ARG CODEX_VERSION=latest
USER root
# hadolint ignore=DL3016
RUN npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "@openai/codex@${CODEX_VERSION}" \
    && npm cache clean --force
USER seeduser

# --- Server image stage ---
# The server image itself. The final `runtime` stage below is an alias of it so
# that `ai-cli` can derive from it while `runtime` stays the last stage.
FROM node:26-slim AS runtime-base

WORKDIR /app

# Run as non-root
# The uid/gid are pinned so bind-mounted host directories can be chowned to a
# known id (see docs/deployment.md#docker).
RUN groupadd -r -g 10001 mcpuser && useradd -r -u 10001 -g mcpuser -d /app mcpuser

# Persistent OAuth token store (`auth login`). A named volume mounted here
# inherits this ownership/mode on first use; bind mounts do not.
RUN mkdir /data && chown mcpuser:mcpuser /data && chmod 0700 /data
# A file path, not a secret.
# hadolint ignore=DL3064
ENV GITHUB_OAUTH_TOKEN_FILE=/data/github-oauth.json
VOLUME /data

# Writable state directories for the pinned uid. WORKDIR /app is root-owned, so
# without these the response cache (CACHE_DIRECTORY=/app/cache) and the audit
# log could not be created. A named volume mounted on either path inherits this
# ownership on first use; bind mounts do not.
RUN mkdir /app/cache /app/audit \
    && chown mcpuser:mcpuser /app/cache /app/audit \
    && chmod 0700 /app/cache /app/audit
ENV CACHE_DIRECTORY=/app/cache
# A file path, not a secret.
# hadolint ignore=DL3064
ENV AUDIT_LOG_PATH=/app/audit/mutations.jsonl
VOLUME /app/audit

# Production dependencies only
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

# Copy only production artifacts
COPY --from=builder /app/build ./build/

ENV NODE_ENV=production
ENV NODE_OPTIONS="--no-warnings"

# Health check. Stdio-only mode (SSE_ENABLED=false and no WEBHOOK_SECRET) has
# no listener, so a live process is all there is to check. Otherwise probe the
# HTTP server's anonymous /health endpoint.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "if(process.env.SSE_ENABLED==='false'&&!process.env.WEBHOOK_SECRET)process.exit(0);fetch('http://127.0.0.1:'+(process.env.HTTP_PORT||3001)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))" || exit 1

USER mcpuser

ENTRYPOINT ["node", "build/bin.js"]

# --- Server image with AI CLIs (opt-in) ---
# runtime plus the Claude Code and Codex CLIs, for AI_<ROLE>_PROVIDER=claude-cli
# or codex-cli in a container. The runtime user's home (/app) is root-owned, so
# the CLIs get a writable HOME for the pinned uid 10001. Pass the subscription
# token as the secret file CLAUDE_CODE_OAUTH_TOKEN (see docs/deployment.md).
# Build: docker build --target ai-cli -t gpm-ai-cli .
FROM runtime-base AS ai-cli
ARG CLAUDE_CODE_VERSION=latest
ARG CODEX_VERSION=latest
USER root
# hadolint ignore=DL3016
RUN npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "@openai/codex@${CODEX_VERSION}" \
    && npm cache clean --force \
    && mkdir /home/mcpuser && chown mcpuser:mcpuser /home/mcpuser && chmod 0700 /home/mcpuser
ENV HOME=/home/mcpuser
USER mcpuser

# --- Runtime stage (keep LAST: a plain `docker build .` produces this) ---
FROM runtime-base AS runtime
