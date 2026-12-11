# Shorproof testnet relayer. Build from the repo root:
#   docker build -f services/relayer/Dockerfile -t shorproof-relayer .
#   docker run --env-file relayer.env -p 127.0.0.1:3311:8787 shorproof-relayer
# The key is never baked in: RELAYER_PRIVATE_KEY and SHORPROOF_POOL_TESTNET come from the
# env file at run time (see deploy/vps/deploy-relayer.sh). .dockerignore keeps .env and
# keystore/ out of the build context.

FROM node:26-alpine
RUN npm install -g pnpm@11.1.2
WORKDIR /repo
COPY . .
RUN --mount=type=cache,id=shorproof-pnpm-store,target=/pnpm-store \
    pnpm install --frozen-lockfile --filter "@shorproof/relayer..." \
      --store-dir=/pnpm-store --network-concurrency=4 --fetch-timeout=600000 --fetch-retries=5 \
 && pnpm --filter @shorproof/relayer typecheck
RUN addgroup -S app && adduser -S app -G app && mkdir -p /data && chown app:app /data
USER app
WORKDIR /repo/services/relayer
# The batch solver (off unless RELAYER_SOLVER_SEED is set) keeps sealed order openings and bb.js's
# CRS under /data, so the container can run read-only with a volume there.
ENV NODE_ENV=production RELAYER_PORT=8787 RELAYER_DATA_DIR=/data/orders CRS_PATH=/data/bb-crs
VOLUME /data
EXPOSE 8787
# tsx runs the TypeScript sources of the relayer and its workspace packages directly.
CMD ["node", "node_modules/tsx/dist/cli.mjs", "src/server.ts"]
