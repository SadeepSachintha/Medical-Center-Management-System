# Step 1: Build static assets
FROM node:22-alpine AS builder
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build

# Step 2: Set up production server
FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/server ./server
RUN mkdir -p /app/data && chown -R node:node /app/data
EXPOSE 3001
ENV NODE_ENV=production
ENV MCMS_DB_FILE=/app/data/db.json
USER node
CMD ["node", "server/index.cjs"]
