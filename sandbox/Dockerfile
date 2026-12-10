# Agent sandbox: one container per task, worktree mounted at /work, nothing else from the host.
FROM node:22-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ripgrep ca-certificates curl python3 \
 && rm -rf /var/lib/apt/lists/*

# Pin to the version the design was verified against.
RUN npm install -g @opencode/cli@2.5.1 && npm cache clean --force

# Non-root user; no sudo.
RUN useradd -m -u 10001 agent
USER agent
WORKDIR /work
ENV HOME=/home/agent CI=1

ENTRYPOINT ["opencode"]
