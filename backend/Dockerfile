FROM node:20-alpine

WORKDIR /app

# OpenSSL requerido por Prisma Query Engine en Alpine Linux
RUN apk add --no-cache openssl

# Copiar manifiesto de dependencias y lockfile
COPY package*.json ./

# Instalar dependencias estrictamente de producción
RUN npm ci --omit=dev

# Copiar el código fuente y esquema de Prisma
COPY . .

# Generar cliente Prisma nativo para Alpine Linux (después de COPY . . para evitar sobreescrituras)
RUN npx prisma generate

EXPOSE 4000

# Arranque seguro en producción (sin DDL de migraciones; se ejecutan externamente con saas_migrator)
CMD ["npm", "start"]
