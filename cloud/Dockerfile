FROM node:24-alpine AS build
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --include=dev --no-audit --no-fund
COPY src/ src/
COPY migrations/ migrations/
RUN npm run build:node

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /build/dist/node/ ./
USER 501:20
HEALTHCHECK --interval=30s --start-period=5s --timeout=5s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 8787) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]
CMD ["node", "server.cjs"]
