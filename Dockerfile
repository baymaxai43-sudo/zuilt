# ZUILT background worker image (apps/worker ONLY).
#
# The web app (apps/web) deploys on Vercel; this image is for Rumpty, so the host
# builds the worker and nothing else, whatever its auto-detection thinks.
#
#   docker build -t zuilt-worker .
#   docker run --env-file .env zuilt-worker
#
# Secrets come from the host's env vars at runtime; none are baked into the image.

FROM node:22.12-slim AS build
WORKDIR /app
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile --filter "@zuilt/worker..."
RUN pnpm --filter @zuilt/worker build
# Production-only node_modules for the worker (workspace packages are bundled by tsup).
RUN pnpm --filter @zuilt/worker deploy --prod --legacy /out && cp -r apps/worker/dist /out/dist

FROM node:22.12-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /out/package.json ./package.json
COPY --from=build /out/node_modules ./node_modules
COPY --from=build /out/dist ./dist
USER node
CMD ["node", "dist/main.js"]
