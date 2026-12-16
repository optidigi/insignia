# Public base identity matches existing reviewed ordinary worker packaging.
FROM public.ecr.aws/docker/library/node:26.15.0-bookworm-slim@sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f
WORKDIR /srv/insignia/verifier
RUN chown node:node /srv/insignia/verifier && chmod 0700 /srv/insignia/verifier
COPY --chown=node:node verifier-package/ ./
USER node
ENV NODE_ENV=production
ENTRYPOINT ["/srv/insignia/verifier/bin/node", "/srv/insignia/verifier/deployment/release-verifier/bootstrap.mts"]
CMD []
