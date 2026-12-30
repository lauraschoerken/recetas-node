# ── Stage 1: Build ──────────────────────────────────────────────────────────
FROM node:20-alpine AS builder
WORKDIR /app

# OpenSSL necesario para Prisma en Alpine
RUN apk add --no-cache openssl

# Copiar manifests e instalar dependencias (incluye generación del cliente Prisma)
COPY package*.json ./
COPY prisma ./prisma
RUN npm ci --no-audit --no-fund
RUN npx prisma generate

# Compilar TypeScript
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# ── Stage 2: Production ──────────────────────────────────────────────────────
FROM node:20-alpine
WORKDIR /app

# OpenSSL necesario para que Prisma funcione en Alpine; pg_dump para las copias
RUN apk add --no-cache openssl postgresql16-client

# Solo lo necesario en producción
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/prisma ./prisma
COPY package*.json ./

ENV RECIPE_IMAGES_PATH=/app/recipe-images
RUN mkdir -p /app/recipe-images
VOLUME ["/app/recipe-images"]

EXPOSE 3001

# Ejecutar migraciones pendientes y arrancar el servidor
CMD sh -c "npx prisma migrate deploy && node dist/index.js"
