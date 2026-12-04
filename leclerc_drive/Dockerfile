# Leclerc Drive MCP — add-on Home Assistant.
#
# Build stage: the server's code comes from this repository at a pinned commit (MCP_COMMIT),
# installed from package-lock.json (integrity-checked) with no install script allowed.
# Runtime stage: Debian Chromium + a virtual display reachable through HA ingress (noVNC),
# no git, no compiler, no npm dev dependency.

ARG BUILD_FROM
# Official Node 22 image (multi-arch index), pinned by digest.
ARG NODE_IMAGE=node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb

FROM ${NODE_IMAGE} AS build
ARG MCP_COMMIT=dfe650537982bf741edd1b0124ec7f923bcd90f4
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/*
RUN git clone --quiet https://github.com/silvinus/mcp-leclerc-drive.git /src \
 && git -C /src -c advice.detachedHead=false checkout --quiet "${MCP_COMMIT}" \
 && test "$(git -C /src rev-parse HEAD)" = "${MCP_COMMIT}"
WORKDIR /app
RUN cp /src/package.json /src/package-lock.json /src/tsconfig.json /app/ \
 && cp -r /src/src /app/src \
 && npm ci --ignore-scripts --no-audit --no-fund \
 && npx --no-install tsc \
 && npm prune --omit=dev --ignore-scripts --no-audit --no-fund \
 && rm -rf /app/src /root/.npm

FROM ${NODE_IMAGE}
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      chromium xvfb x11vnc novnc python3-websockify \
      iptables jq tini procps fonts-liberation fonts-noto-color-emoji ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --system --uid 1001 --create-home --home-dir /home/mcp --shell /usr/sbin/nologin mcp \
 && useradd --system --uid 1002 --no-create-home --shell /usr/sbin/nologin egress \
 && cp -r /usr/share/novnc /opt/novnc
COPY --from=build /app /app
COPY rootfs/ /
RUN chmod 0755 /usr/local/bin/leclerc-run /usr/local/bin/leclerc-firewall \
 && cp /opt/novnc-index/index.html /opt/novnc/index.html
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/leclerc-run"]
