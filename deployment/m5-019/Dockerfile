FROM node:26.14.0-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c

WORKDIR /srv/insignia
COPY --chown=node:node runtime/ ./
COPY --chmod=0555 tools/dbmate /usr/local/bin/dbmate
USER node
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000
EXPOSE 3000
CMD ["node", "dist/server/entry.mjs"]
