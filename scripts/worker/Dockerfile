# Build candidate only. Actual disposable image controls run separately in CI.
FROM public.ecr.aws/docker/library/node:26.15.0-bookworm-slim@sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f
WORKDIR /srv/insignia/worker
COPY --chown=node:node worker-package/ ./
USER node
ENV NODE_ENV=production
ENTRYPOINT []
CMD ["/usr/local/bin/node", "/srv/insignia/worker/dist/main.js"]
