# ZUILT backend service image for Rumpty: the HTTP API (@zuilt/api) and the background
# job worker in ONE process (apps/worker/src/main.ts).
#
# The web app (apps/web) deploys on Vercel and calls this service's API; this image
# builds the backend and nothing else, whatever the host's auto-detection thinks.
# Workspace packages (@zuilt/api and the service packages) are bundled by tsup; only
# the npm dependencies are installed in the runtime image.
#
#   docker build -t zuilt-backend .
#   docker run --env-file .env -e PORT=4000 -p 4000:4000 zuilt-backend
#   curl localhost:4000/health        # 200 with database and configuration status
#
# Secrets come from the host's env vars at runtime; none are baked into the image.

FROM node:22-slim AS build
WORKDIR /app
# Old bundled corepack fails npm signature checks; install the pinned pnpm directly.
RUN npm install -g pnpm@10.34.10
COPY . .
RUN pnpm install --frozen-lockfile --filter "@zuilt/worker..."
RUN pnpm --filter @zuilt/worker build
# Production-only node_modules for the service (workspace packages are bundled by tsup).
RUN pnpm --filter @zuilt/worker deploy --prod --legacy /out && cp -r apps/worker/dist /out/dist

FROM node:22-slim
ENV NODE_ENV=production
# The API listens on PORT (Rumpty sets it; 4000 otherwise).
ENV PORT=4000
EXPOSE 4000
WORKDIR /app
COPY --from=build /out/package.json ./package.json
COPY --from=build /out/node_modules ./node_modules
COPY --from=build /out/dist ./dist
USER node
CMD ["node", "dist/main.js"]
