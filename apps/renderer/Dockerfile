# The clip renderer: ffmpeg behind a small HTTP server, for a DigitalOcean MicroVM.
# Node runs the TypeScript sources directly (type stripping), so there is no
# build step and no node_modules: the server uses only Node's standard library.
#
#   docker build -t renderer apps/renderer
FROM node:24.11.1-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json ./
COPY src ./src

ENV PORT=8080
EXPOSE 8080
USER node
CMD ["node", "src/main.ts"]
