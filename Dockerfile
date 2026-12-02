# dev.agents on c0mpute Apps. State (accounts, runs, webhooks) is one SQLite file in
# /data, which c0mpute snapshots to the standbys. Repositories are cloned into /work
# and removed after each run. No HEALTHCHECK: the c0mpute worker probes /health and a
# Docker HEALTHCHECK fights its snapshot pause.

# Dependencies (ThreatCrush pulls better-sqlite3, which may need a native build).
FROM node:24-slim AS deps
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

FROM node:24-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json package-lock.json ./
COPY src ./src
COPY public ./public
COPY library ./library
RUN chmod -R a+rX /app && install -d -o node -g node -m 750 /data /work
ENV NODE_ENV=production PORT=8080 HOST=0.0.0.0 DB_PATH=/data/devagents.db WORK_DIR=/work HOME=/work NODE_NO_WARNINGS=1
USER node
EXPOSE 8080
CMD ["node", "src/server.js"]
