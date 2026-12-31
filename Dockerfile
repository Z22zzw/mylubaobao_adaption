# syntax=docker/dockerfile:1.7

# ==============================================================================
# Stage 1: 前端构建（仅在云端 CI 执行，不留在最终镜像）
# ==============================================================================
FROM node:24-slim AS builder

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY index.html vite.config.ts tsconfig.json ./
COPY public ./public
COPY src ./src

ARG VITE_CDN_BASE=""
ARG ASSET_BASE=""
ENV VITE_CDN_BASE=${VITE_CDN_BASE}
ENV ASSET_BASE=${ASSET_BASE}

RUN npm run build

# ==============================================================================
# Stage 2: 仅安装生产依赖（剔除 vite/typescript/eslint 等 devDependencies）
# ==============================================================================
FROM node:24-slim AS prod-deps

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# ==============================================================================
# Stage 3: Nginx 静态与反代镜像（--target nginx）
# 负责高并发静态资源缓存/gzip 与反向代理，减轻 Node 容器压力
# ==============================================================================
FROM nginx:1.27-alpine AS nginx

COPY nginx/default.conf /etc/nginx/conf.d/default.conf
COPY --from=builder /app/dist /usr/share/nginx/html

EXPOSE 80

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1/api/healthz >/dev/null 2>&1 || exit 1

# ==============================================================================
# Stage 4 (Default): Node.js 24 运行时镜像（--target runtime）
# 直接以 node src/server/main.ts 启动，不再在容器启动时重新运行 vite build
# ==============================================================================
FROM node:24-slim AS runtime

WORKDIR /app

ENV NODE_ENV=production \
    PORT=5173 \
    MYLUBAOBAO_DEPLOY_MODE=cloud \
    MYLUBAOBAO_DATA_DIR=/data

COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY package.json ./
COPY src ./src
COPY public ./public

RUN mkdir -p /data && chown -R node:node /data /app

USER node

EXPOSE 5173

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||5173)+'/api/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/server/main.ts"]
