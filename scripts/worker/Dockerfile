# Build candidate only. Actual disposable image controls run separately in CI.
FROM node:26.14.0-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c
WORKDIR /srv/insignia/worker
COPY --chown=node:node worker-package/ ./
USER node
ENV NODE_ENV=production
ENTRYPOINT []
CMD ["/usr/local/bin/node", "/srv/insignia/worker/dist/main.js"]
