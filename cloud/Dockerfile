# pipi's cloud (`cloud/server.mjs`). Build from the repository root:
#
#   docker build -f cloud/Dockerfile -t pipi-cloud .
#   docker run -p 8787:8787 -e PIPI_CLOUD_SECRET=change-me -v pipi-cloud-data:/data pipi-cloud
#
# It has no dependencies: the cloud and sidecar files copied below are all of it.
FROM node:22-alpine
WORKDIR /app
COPY cloud/server.mjs cloud/server.mjs
COPY cloud/apns.mjs cloud/apns.mjs
COPY cloud/shared.mjs cloud/shared.mjs
COPY sidecar/ws.mjs sidecar/ws.mjs
COPY sidecar/push-crypto.mjs sidecar/push-crypto.mjs
ENV PORT=8787 PIPI_CLOUD_DATA=/data
VOLUME /data
EXPOSE 8787
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8787) + '/healthz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
CMD ["node", "cloud/server.mjs"]
