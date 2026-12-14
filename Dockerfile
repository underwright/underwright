FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci
COPY tsconfig.json ./
COPY src/ src/
RUN npm run build && npm prune --omit=dev

# gh-657: official worker image (`docker build --target worker`). Needs only
# UW_ENROLL (copied from the board's Fleet pane): first boot enrolls and waits
# for approval, later boots reuse the node credential kept in /state. The
# worker never sees UNDERWRIGHT_TOKEN. Install agent harness CLIs (claude,
# codex, ...) in a derived image or mount them; `node up` attests what it finds.
FROM node:22-slim AS worker
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates openssh-client \
 && rm -rf /var/lib/apt/lists/* \
 && useradd -r -m -u 10001 underwright \
 && install -d -m 700 -o underwright -g underwright /state
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/dist dist
COPY package.json ./
ENV UNDERWRIGHT_NODE_DIR=/state
VOLUME /state
USER underwright
ENTRYPOINT ["node", "dist/cli.js", "node", "up"]

# Control plane (default target — keep last).
FROM node:22-slim
WORKDIR /app
RUN useradd -r -u 10001 underwright
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/dist dist
COPY package.json ./
ENV UNDERWRIGHT_DB=/data/underwright.db
VOLUME /data
USER underwright
EXPOSE 8741
ENTRYPOINT ["node", "dist/cli.js"]
CMD ["serve", "--http", "0.0.0.0:8741"]
