# The PostgreSQL of every CI database, pinned here once. A Dockerfile, so scripts/ci/docker-build.sh can fall
# back to another registry when ECR Public refuses the pull; a service container cannot.
FROM public.ecr.aws/docker/library/postgres:18.7-trixie@sha256:5bf055c7e002b432aea71501b03b09c53097f68e4456a87529efb48637fae579
