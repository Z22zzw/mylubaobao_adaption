# syntax=docker/dockerfile:1.7

# ==============================================================================
# Stage 1: 前端构建（仅在云端 CI 执行，不留在最终镜像）
# 使用 node:24-alpine 与 prod-deps/runtime 共享同一基础镜像，减少拉取与缓存体积
# ==============================================================================
FROM node:24-alpine AS builder

WORKDIR /app

COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm ci --no-audit --no-fund

COPY index.html vite.config.ts tsconfig.json ./
COPY public ./public
COPY src ./src

ARG VITE_CDN_BASE=""
ARG ASSET_BASE=""
ENV VITE_CDN_BASE=${VITE_CDN_BASE}
ENV ASSET_BASE=${ASSET_BASE}

RUN npm run build

# ==============================================================================
# Stage 2: 仅安装生产依赖（剔除 devDependencies、非 musl 原生二进制与无用构建产物）
# ==============================================================================
FROM node:24-alpine AS prod-deps

WORKDIR /app

COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev --no-audit --no-fund && \
    rm -rf \
      node_modules/@napi-rs/canvas-linux-*-gnu \
      node_modules/pdfjs-dist/build \
      node_modules/pdfjs-dist/web \
      node_modules/pdfjs-dist/types && \
    find node_modules -type f \( \
      -name "*.map" -o \
      -name "*.d.ts" -o \
      -name "*.d.mts" -o \
      -name "*.d.cts" \
    \) -delete && \
    node -e "import('@napi-rs/canvas').then(m => { m.createCanvas(4, 4); })"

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
# Stage 4 (Default): Node.js 24 Alpine 运行时镜像（--target runtime）
# 直接以 node src/server/main.ts 启动，不再在容器启动时重新运行 vite build
# 使用 COPY --chown 避免 chown -R 触发 OverlayFS 整层复制膨胀
# ==============================================================================
FROM node:24-alpine AS runtime

WORKDIR /app

ENV NODE_ENV=production \
    PORT=5173 \
    MYLUBAOBAO_DEPLOY_MODE=cloud \
    MYLUBAOBAO_DATA_DIR=/data

RUN mkdir -p /data /app/public && \
    chown node:node /data /app /app/public && \
    ln -s /app/dist/fonts /app/public/fonts && \
    ln -s /app/dist/avatars /app/public/avatars

COPY --chown=node:node --from=prod-deps /app/node_modules ./node_modules
COPY --chown=node:node --from=builder /app/dist ./dist
COPY --chown=node:node package.json ./
COPY --chown=node:node src/server ./src/server
COPY --chown=node:node src/contracts ./src/contracts
# participant-page.ts at runtime reads these files directly
COPY --chown=node:node src/features/participant ./src/features/participant
COPY --chown=node:node src/styles/tokens.css ./src/styles/tokens.css

USER node

EXPOSE 5173

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||5173)+'/api/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/server/main.ts"]
