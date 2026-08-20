FROM node:20-bookworm-slim

ENV NODE_ENV=production
ENV PUPPETEER_SKIP_DOWNLOAD=true
WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --chown=node:node . .
RUN npx prisma generate \
    && mkdir -p /app/public/uploads \
    && chown -R node:node /app/public/uploads

USER node
EXPOSE 3000

CMD ["sh", "-c", "npx prisma migrate deploy && exec node server.js"]
