# Shorproof site. Build from the repo root:
#   docker build -f apps/site/Dockerfile -t shorproof-site .
#   docker run -p 3000:3000 shorproof-site
# NEXT_PUBLIC_* values are inlined at build time, so pass them as build args.

FROM node:26-alpine AS build
RUN npm install -g pnpm@11.1.2
WORKDIR /repo
ARG NEXT_PUBLIC_SITE_URL=https://shorproof.dev
ARG NEXT_PUBLIC_X_HANDLE=ShorProof_dev
ARG NEXT_PUBLIC_SHOR_ADDRESS=
ENV NEXT_PUBLIC_SITE_URL=$NEXT_PUBLIC_SITE_URL \
    NEXT_PUBLIC_X_HANDLE=$NEXT_PUBLIC_X_HANDLE \
    NEXT_PUBLIC_SHOR_ADDRESS=$NEXT_PUBLIC_SHOR_ADDRESS \
    NEXT_TELEMETRY_DISABLED=1
COPY . .
# The store lives in a BuildKit cache, so a retry after a slow or dropped download resumes
# instead of starting over. Low concurrency + long timeout survive slow links.
RUN --mount=type=cache,id=shorproof-pnpm-store,target=/pnpm-store \
    pnpm install --frozen-lockfile --filter "@shorproof/site..." \
      --store-dir=/pnpm-store --network-concurrency=4 --fetch-timeout=600000 --fetch-retries=5
RUN pnpm --filter @shorproof/site build

FROM node:26-alpine AS run
WORKDIR /app
ENV NODE_ENV=production PORT=3000 HOSTNAME=0.0.0.0 NEXT_TELEMETRY_DISABLED=1
RUN addgroup -S app && adduser -S app -G app
COPY --from=build --chown=app:app /repo/apps/site/.next/standalone ./
COPY --from=build --chown=app:app /repo/apps/site/.next/static ./apps/site/.next/static
COPY --from=build --chown=app:app /repo/apps/site/public ./apps/site/public
COPY --from=build --chown=app:app /repo/apps/site/assets ./apps/site/assets
USER app
EXPOSE 3000
# Optional at runtime: ETHEREUM_RPC_URL (ENS lookups), plus any RPC overrides read by packages/qscore.
CMD ["node", "apps/site/server.js"]
