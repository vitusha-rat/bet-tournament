#!/bin/sh
# Production compose with both files and the secrets file; plain `docker compose` would start the local profile.
cd "$(dirname "$0")/.." && exec docker compose --env-file deploy/.env.prod -f docker-compose.yml -f deploy/compose.prod.yml "$@"
