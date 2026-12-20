# Static site for insigniacustomizer.com, served by unprivileged nginx on :8080.
FROM public.ecr.aws/nginx/nginx-unprivileged:1.31.7-alpine@sha256:b5047b9b76845eac124358373c6852377c52e4b05834a47647e955dd91cb8f1e
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY public/ /usr/share/nginx/html/
EXPOSE 8080
# Traefik routes to a container once it is healthy, so check every second until then; a release is offline that long.
HEALTHCHECK --interval=30s --timeout=3s --start-period=30s --start-interval=1s CMD wget -qO- http://127.0.0.1:8080/healthz >/dev/null || exit 1
