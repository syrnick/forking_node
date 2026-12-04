# syntax=docker/dockerfile:1
# Runtime base image with the patched Node (node:fork, --experimental-fork),
# laid out like the official node:*-slim images: node, npm and npx on PATH, a
# `node` user (uid 1000). Debian trixie, because the binary is built on
# Ubuntu 24.04 (glibc 2.39, GCC 13 libstdc++); bookworm's are too old.
# Built by docker/build-runtime-image.sh, which stages ctx/.
FROM debian:trixie-slim
RUN groupadd --gid 1000 node && useradd --uid 1000 --gid node --shell /bin/bash --create-home node \
 && apt-get update && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/*
COPY ctx/node /usr/local/bin/node
COPY ctx/npm /usr/local/lib/node_modules/npm
COPY ctx/include /usr/local/include/node
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
 && node --experimental-fork -e "require('node:fork')" \
 && node -p 'process.version' && npm -v
ENV NODE_VERSION=26.13.1
CMD ["node"]
