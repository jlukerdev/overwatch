# The OverWatch Server image (F2.0.0-2), for linux/arm64 and linux/amd64.
#
#   docker build -t overwatch-server .                       this machine's CPU
#   docker buildx build --platform linux/arm64,linux/amd64 . both
#
# Everything that does not depend on the target CPU runs once, on the build machine
# ($BUILDPLATFORM); only the last stage is per CPU. The server is one bundled file, so the final
# image has no node_modules, no source and no build tools. No secret is ever an ARG, ENV or COPY:
# the key arrives at run time (docker/compose.yml).
#
# The Node image is pinned by digest (the multi-platform index). To update it, take the new one from
# `docker buildx imagetools inspect node:24-trixie-slim` and change all three lines.
# Dependabot does the same (.github/dependabot.yml).

FROM --platform=$BUILDPLATFORM node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6 AS build
WORKDIR /src
COPY package.json package-lock.json ./
# No install scripts: Electron's would download 100 MB the server does not use.
RUN --mount=type=cache,target=/root/.npm npm ci --ignore-scripts --no-audit --no-fund
COPY . .
RUN npm run build:server

# go2rtc for the *target* CPU, checked against the SHA-256 in scripts/go2rtc.manifest.json.
FROM --platform=$BUILDPLATFORM node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6 AS go2rtc
ARG TARGETARCH
WORKDIR /src
COPY scripts/package.json scripts/fetch-go2rtc.ts scripts/go2rtc.manifest.json scripts/
COPY scripts/lib/go2rtc.ts scripts/lib/
RUN set -eu; \
    case "$TARGETARCH" in \
      amd64) arch=x64 ;; \
      arm64) arch=arm64 ;; \
      *) echo "OverWatch Server runs on arm64 and amd64, not $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    node scripts/fetch-go2rtc.ts --target "linux-$arch"; \
    install -D -m 0755 "resources/bin/linux-$arch/go2rtc" /out/go2rtc

FROM node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6
# lsof: on Linux go2rtcManager proves that the listener on go2rtc's port is its own child, and does
# not start video without it.
# /data belongs to the image's `node` user, uid 1000. A new named volume copies that owner, and 1000
# is also the first user on Raspberry Pi OS, who can then own the key file (docker/compose.yml).
RUN apt-get update \
  && apt-get install -y --no-install-recommends lsof \
  && rm -rf /var/lib/apt/lists/* \
  && install -d -o 1000 -g 1000 -m 0700 /data
ENV NODE_ENV=production
# Root owns the program files, so the server cannot change its own code.
COPY --from=go2rtc /out/go2rtc /app/bin/go2rtc
COPY --from=build /src/out-server/web /app/web
COPY --from=build /src/out-server/server /app/server
USER 1000:1000
WORKDIR /app
VOLUME /data
EXPOSE 8443
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --start-interval=2s --retries=3 \
  CMD ["node", "/app/server/index.js", "healthcheck"]
ENTRYPOINT ["node", "/app/server/index.js"]

ARG OVERWATCH_VERSION=dev
ARG OVERWATCH_REVISION=unknown
LABEL org.opencontainers.image.title="OverWatch Server" \
      org.opencontainers.image.description="Live camera grid Views for UniFi Protect or RTSP cameras, for browsers on your network" \
      org.opencontainers.image.source="https://github.com/jlukerdev/overwatch" \
      org.opencontainers.image.version="$OVERWATCH_VERSION" \
      org.opencontainers.image.revision="$OVERWATCH_REVISION"
