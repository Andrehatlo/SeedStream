# ---- build stage (install prod deps only) ----
FROM node:20-alpine AS deps
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev

# ---- runtime stage ----
FROM node:20-alpine
WORKDIR /app

# Copy production node_modules from build stage
COPY --from=deps /app/node_modules ./node_modules

# Copy application source
COPY server.js ./
COPY public/   ./public/

# sessions.json is written at runtime — keep it inside the container
# (mount a volume at /app if you want persistence across restarts)
ENV PORT=3000
EXPOSE 3000

CMD ["node", "server.js"]
