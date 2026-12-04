# Stage 1: Install dependencies
FROM node:22-alpine AS deps
RUN apk add --no-cache libc6-compat
# Native modules (better-sqlite3) have no prebuilt musl binary for every Node release and fall back to node-gyp,
# which needs a compiler toolchain. It is only installed in this throw-away stage, not in the runtime image.
RUN apk add --no-cache python3 make g++
WORKDIR /app

# Enable the repository-pinned pnpm version via corepack
RUN corepack enable && corepack prepare pnpm@12.3.4 --activate

# Copy package files, lockfile, .npmrc and prisma schema
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY prisma ./prisma/
# Prisma's postinstall hook runs during dependency installation and needs the
# project-level config to resolve the split schema directory.
COPY prisma.config.ts ./prisma.config.ts
RUN pnpm install --frozen-lockfile

# Runtime packages only: the build and test tools of the full install made the image about 3 GB, which every deploy had to pull.
# tsx is a runtime dependency (the release job runs the seeds with it); @next/swc is only used to build.
FROM deps AS prod-deps
RUN CI=true pnpm install --frozen-lockfile --prod  && pnpm exec prisma generate  && rm -rf node_modules/.pnpm/@next+swc-* node_modules/@next/swc-*

# Stage 2: Build the application
FROM node:22-alpine AS builder
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@12.3.4 --activate
COPY --from=deps /app/node_modules ./node_modules
COPY . .

# Generate Prisma Client
RUN pnpm exec prisma generate

# Build Next.js with limited memory
ENV NEXT_TELEMETRY_DISABLED 1
# DOCKER_BUILD=1 → skips tsc/eslint in next.config.ts (prevents OOM on low-RAM VPS)
# The auth module fails closed when JWT_SECRET is absent. Use a non-production
# build placeholder for static Next.js evaluation; it is not used at runtime.
ENV DOCKER_BUILD 1
RUN JWT_SECRET='ci-only-build-secret-not-for-production' \
    NODE_OPTIONS='--max-old-space-size=3072' \
    pnpm run build

# Stage 3: Production runner
FROM node:22-alpine AS runner
WORKDIR /app
RUN apk add --no-cache tzdata curl

ENV NODE_ENV production
ENV NEXT_TELEMETRY_DISABLED 1

# Create a non-root user for security
RUN addgroup --system --gid 1001 nodejs
RUN adduser --system --uid 1001 nextjs

# Copy necessary files from builder
COPY --from=builder /app/public ./public
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/prisma.config.ts ./prisma.config.ts
COPY --from=builder /app/docker-entrypoint.sh ./docker-entrypoint.sh
COPY --from=prod-deps /app/node_modules ./node_modules
# The release job runs Prisma and the DB-backed catalog reconciliation from this
# image before Coolify switches traffic. Keep the small source dependency graph
# in the runner so `pnpm run db:release` is self-contained and reproducible.
COPY --from=builder /app/src/config/rbac-permissions.ts ./src/config/rbac-permissions.ts
COPY --from=builder /app/src/config/rbac-bootstrap.ts ./src/config/rbac-bootstrap.ts
COPY --from=builder /app/src/config/roles.ts ./src/config/roles.ts
COPY --from=builder /app/src/config/valid-roles.ts ./src/config/valid-roles.ts
COPY --from=builder /app/src/config/project-type-catalog.ts ./src/config/project-type-catalog.ts
COPY --from=builder /app/src/config/workflow-policy.ts ./src/config/workflow-policy.ts

# Automatically leverage output traces to reduce image size
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
COPY --from=builder /app/scripts ./scripts

# Create uploads directory and set permissions
RUN mkdir -p uploads/contractors && chown -R nextjs:nodejs uploads scripts && chmod +x docker-entrypoint.sh

USER nextjs

EXPOSE 3000

ENV PORT 3000
ENV HOSTNAME "0.0.0.0"

# Container liveness must not depend on sync freshness. A delayed external cron tick
# must never make Docker restart a healthy web process; /api/health remains the full
# dependency/sync monitor for operators and uptime alerts.
HEALTHCHECK --interval=60s --timeout=10s --start-period=120s --retries=3 CMD node -e "fetch('http://127.0.0.1:3000/api/health/live').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["./docker-entrypoint.sh"]
# Header limit 64 KB (Node's default is 16 KB): a browser carrying more than 16 KB of cookies, e.g. from other sites on the same parent
# domain, got "Bad Request" (431) even on /login, and could not sign in. The flag is on the command line so no env setting overrides it.
CMD ["node", "--max-http-header-size=65536", "server.js"]
