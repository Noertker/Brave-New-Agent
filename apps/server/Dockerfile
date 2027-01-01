# Single long-running container. Dev and prod both run via tsx (no build step yet).
FROM node:22-slim

RUN npm install -g pnpm@10
WORKDIR /app

# Install deps first for layer caching
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/client/package.json packages/client/
COPY apps/server/package.json apps/server/
RUN pnpm install --frozen-lockfile

COPY . .

EXPOSE 8080
CMD ["pnpm", "--filter", "@bna/server", "start"]
