FROM node:22-alpine AS web
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY vite.config.ts ./
COPY web ./web
RUN npm run build:web

# One image for the API, the worker and the setup job; each runs a different command.
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY migrations ./migrations
COPY scripts ./scripts
COPY --from=web /app/web/dist ./web/dist
RUN mkdir -p /data/uploads && chown -R node:node /data
USER node
CMD ["node", "src/api/main.ts"]
