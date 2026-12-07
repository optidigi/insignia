# Public base identity matches existing reviewed ordinary worker packaging.
FROM node:26.14.0-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c
WORKDIR /srv/insignia/verifier
RUN chown node:node /srv/insignia/verifier && chmod 0700 /srv/insignia/verifier
COPY --chown=node:node verifier-package/ ./
USER node
ENV NODE_ENV=production
ENTRYPOINT ["/srv/insignia/verifier/bin/node", "/srv/insignia/verifier/deployment/release-verifier/bootstrap.mts"]
CMD []
