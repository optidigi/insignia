FROM public.ecr.aws/docker/library/node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214
WORKDIR /srv/insignia/worker
COPY --chown=node:node worker-package/ ./
USER node
ARG INSIGNIA_COMMIT
ENV NODE_ENV=production INSIGNIA_COMMIT=$INSIGNIA_COMMIT
ENTRYPOINT []
CMD ["/usr/local/bin/node", "/srv/insignia/worker/dist/main.js"]
