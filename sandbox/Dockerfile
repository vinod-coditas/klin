# Agent sandbox: one container per task, worktree mounted at /work, nothing else from the host.
FROM node:22-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ripgrep ca-certificates curl python3 \
 && rm -rf /var/lib/apt/lists/*

# Pin to the version the design was verified against.
RUN npm install -g @opencode/cli@2.5.1 && npm cache clean --force

# Real-browser UI tests: the Playwright CLI and headless Chromium (with its system libraries), baked in so test runs need no network.
# Specs import "@playwright/test"; the factory links the global install into the work copy (see factory/uitest.ts).
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN npm install -g @playwright/test@1.49.1 \
 && playwright install --with-deps chromium \
 && chmod -R a+rX /ms-playwright \
 && rm -rf /var/lib/apt/lists/* && npm cache clean --force

# The TypeScript monorepo stack: pnpm 10 through corepack (the repo's pinned version downloads once through the proxy into a shared cache),
# and PostgreSQL 17 for tests that need a database (started inside the test container by factory-db; no compose, no network).
ENV COREPACK_HOME=/opt/corepack COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable pnpm && corepack prepare pnpm@10 --activate && chmod -R a+rwX /opt/corepack
RUN apt-get update && apt-get install -y --no-install-recommends gnupg lsb-release \
 && curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc | gpg --dearmor -o /usr/share/keyrings/pgdg.gpg \
 && echo "deb [signed-by=/usr/share/keyrings/pgdg.gpg] https://apt.postgresql.org/pub/repos/apt $(lsb_release -cs)-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
 && apt-get update && apt-get install -y --no-install-recommends postgresql-17 \
 && (pg_dropcluster 17 main --stop 2>/dev/null || true) \
 && rm -rf /var/lib/apt/lists/*
ENV PATH=/usr/lib/postgresql/17/bin:$PATH
COPY factory-db.sh /usr/local/bin/factory-db
RUN sed -i 's/\r$//' /usr/local/bin/factory-db && chmod +x /usr/local/bin/factory-db # a Windows checkout may have CRLF line endings; a CRLF shebang cannot run

# Non-root user; no sudo.
RUN useradd -m -u 10001 agent
# /cache is a named volume (factory-pkg-cache) that outlives runs: downloaded packages and pinned pnpm versions are reused. A new volume starts as a copy of this folder, so it begins with the image's own pnpm.
RUN mkdir -p /cache && cp -r /opt/corepack /cache/corepack && chown -R agent /cache
USER agent
WORKDIR /work
ENV HOME=/home/agent CI=1

ENTRYPOINT ["opencode"]
