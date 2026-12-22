
FROM node:22-bookworm-slim

WORKDIR /app

COPY package*.json ./

RUN npm ci --omit=dev --no-audit --no-fund

COPY src ./src
COPY scripts ./scripts
COPY migrations ./migrations

USER node

ENV NODE_ENV=production

EXPOSE 3000

CMD ["node", "src/server.ts"]
