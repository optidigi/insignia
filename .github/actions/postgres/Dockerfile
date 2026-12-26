# The PostgreSQL of every CI database, pinned here once. A Dockerfile, so scripts/ci/docker-build.sh can fall
# back to another registry when ECR Public refuses the pull; a service container cannot.
FROM public.ecr.aws/docker/library/postgres:18.7-trixie@sha256:6ffe8a1f493d046f17c6ba72238347d9b9c63bf90d1dd385ecee394942eaf8bc
