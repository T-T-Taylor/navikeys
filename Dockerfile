# syntax=docker/dockerfile:1

# Native modules (navio-blsct, better-sqlite3) are sensitive to the libc and
# Node ABI. Keep the build and runtime images on the same Debian release.
FROM node:24-bookworm AS build

WORKDIR /app
ENV NODE_ENV=development

# navio-blsct compiles libblsct from a pinned navio-core checkout.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
      build-essential \
      cmake \
      git \
      pkg-config \
      python3 \
      swig \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
# postinstall links the SDK SQLite binding, so the script must exist before
# npm ci runs.
COPY scripts ./scripts
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
COPY test ./test
COPY public ./public

RUN npm run verify-native
RUN npm run build

FROM node:24-bookworm-slim AS runtime

WORKDIR /app
ENV NODE_ENV=production \
    BIND=0.0.0.0 \
    PORT=3000 \
    DB_PATH=/app/data/navikeys.db \
    NAVIO_WALLET_DB_PATH=/app/data/navio-wallet.db

COPY --from=build --chown=node:node /app/package.json ./package.json
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/public ./public
COPY --from=build --chown=node:node /app/build ./build

RUN mkdir -p /app/data && chown node:node /app/data

USER node
EXPOSE 3000
VOLUME ["/app/data"]

HEALTHCHECK --interval=60s --timeout=25s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/').then(() => fetch('http://127.0.0.1:3000/healthz')).then(r => r.json()).then(b => process.exit(b.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist/src/server.js"]
