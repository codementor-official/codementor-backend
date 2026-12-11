# syntax=docker/dockerfile:1
FROM node:24-alpine AS base
WORKDIR /app
# argon2 cần toolchain để build native binding
# (không còn cần toolchain native sau khi bỏ argon2)

FROM base AS deps
COPY package*.json ./
RUN --mount=type=cache,target=/root/.npm npm ci

FROM base AS build
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# Client Prisma phải được generate trước khi biên dịch TypeScript
RUN npx prisma generate && npm run build:all && npm prune --omit=dev

FROM node:24-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
# Không chạy bằng root
USER node
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/package.json ./
# Không EXPOSE/CMD cố định: docker-compose chọn app bằng `command`.
# Một image dùng chung cho cả 8 service NestJS — build 1 lần thay vì 8 lần.
#
# Đường dẫn LỒNG HAI LẦN, không phải dist/apps/<svc>/main.js. `nest build` biên dịch cả
# apps/ lẫn libs/, nên rootDir chung là repo root và cây nguồn được giữ nguyên bên trong
# outDir của từng app. scripts/services.mjs đã dùng đúng đường này từ đầu; chỉ Docker sai.
CMD ["node", "dist/apps/core-service/apps/core-service/src/main.js"]
