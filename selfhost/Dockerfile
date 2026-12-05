# build context is the repository root:  docker build -f selfhost/Dockerfile -t morrow .
# glibc image for the build, vite's native bundler ships separate binaries for alpine that lockfiles often lack
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci || npm install
COPY . .
# the version goes next to the server so it can report it
RUN node selfhost/apply.mjs . && node -p "require('./package.json').version" > /version
# vite alone, the desktop shell (tauri) is not needed for the web build
RUN npx vite build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000 \
    VAULT_DIR=/data/vault \
    DATA_DIR=/data \
    STATIC_DIR=/app/dist
COPY --from=build /app/dist ./dist
COPY selfhost/server ./server
COPY --from=build /version ./version
RUN mkdir -p /data && chown -R node:node /data
USER node
VOLUME /data
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:3000/healthz || exit 1
CMD ["node", "server/server.mjs"]
