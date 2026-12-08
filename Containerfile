# Base image for  UI - config loaded from volume mount
#
# Expected volume mount:
#   - /opt/app-root/src/config/ui/ (PVC or ConfigMap)
#   - Must contain: settings.yaml
#
# Build: podman build -f Containerfile -t ai-template-ui:v1.0.0 .
# Run:   podman run -v /path/to/config:/opt/app-root/src/config/ui:ro ai-template-ui:v1.0.0

# Pin at minor level, not patch. Patch-level Hummingbird tags are frozen and do
# not receive security rebuilds: 24.18.0-builder still ships
# ca-certificates-2025.2.80_v9.0.304-9.hum1, which carries the eMudhra roots
# removed by CVE-2026-114406. 24-builder has 2026.2.92_v9.0.319-2.hum1.
FROM registry.access.redhat.com/hi/nodejs:24-builder

USER root

ARG OPA_VERSION=1.20.1
RUN curl -fsSL "https://github.com/open-policy-agent/opa/releases/download/v${OPA_VERSION}/opa_linux_amd64_static" \
    -o /usr/local/bin/opa && chmod 755 /usr/local/bin/opa

WORKDIR /opt/app-root/src

# UI config is NOT baked in — mount config/ui at /opt/app-root/src/config
# (compose: ./config:/opt/app-root/src/config:ro; K8s: ConfigMap/PVC).

COPY --chown=1001:0 package*.json ./
COPY --chown=1001:0 src ./src
COPY --chown=1001:0 public ./public
COPY --chown=1001:0 components.json ./
COPY --chown=1001:0 eslint.config.js ./
COPY --chown=1001:0 vite.config.ts ./
COPY --chown=1001:0 vite-env.d.ts ./
COPY --chown=1001:0 tsconfig.json ./
COPY --chown=1001:0 tsconfig.node.json ./

RUN mkdir -p config/ui && chown -R 1001:0 config && chown -R 1001:0 /opt/app-root/src

USER 1001

COPY --chown=1001:0 entrypoint.sh ./
RUN chmod +x entrypoint.sh && npm ci && npm run build

# Config will be mounted here at runtime from PVC/ConfigMap.
# The code defaults to config/ui/settings.yaml relative to appRoot, so
# UI_CONFIG_PATH is only needed when mounting at a non-standard location.
ENV UI_CONFIG_PATH=config/ui/settings.yaml

ENTRYPOINT ["./entrypoint.sh"]
CMD ["node", "dist/server/index.js"]
