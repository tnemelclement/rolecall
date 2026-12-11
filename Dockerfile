# One image for the orchestrator and the testers: Node 24 (runs TypeScript natively),
# Chromium for Playwright MCP, Xvfb + noVNC for the optional live view, openssl and certutil
# for target.serveHttps (the TLS proxy's run CA, trusted by the testers' Chromium).
FROM node:24.23.0-bookworm-slim

ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    DISPLAY=:99
WORKDIR /app

RUN npm install -g pnpm@10.24.0 \
 && apt-get update \
 && apt-get install -y --no-install-recommends xvfb x11vnc novnc websockify fonts-noto-color-emoji \
      openssl libnss3-tools \
 && apt-get clean

COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --prod \
 && node_modules/.bin/playwright-core install --with-deps chromium \
 && chmod -R a+rx /ms-playwright

COPY docker/entrypoint.sh /usr/local/bin/entrypoint
COPY src ./src

# Chromium runs with --no-sandbox: the container is the sandbox. Never run testers as root.
USER node
ENTRYPOINT ["entrypoint"]
