#!/bin/bash
set -euo pipefail
umask 077
cd /opt/deskany
# This file is generated privately by bootstrap, never supplied by a remote client.
set -a
. ./.env
set +a
VOLUME=$(docker volume inspect deskany_caddy_data --format '{{.Mountpoint}}')
SOURCE="$VOLUME/caddy/certificates/acme-v02.api.letsencrypt.org-directory/$TURN_DOMAIN/$TURN_DOMAIN"
[ -s "$SOURCE.crt" ] && [ -s "$SOURCE.key" ] || exit 0
if cmp -s "$SOURCE.crt" turn-certs/tls.crt && cmp -s "$SOURCE.key" turn-certs/tls.key; then
    exit 0
fi
# Match the pinned coturn image's nobody:nogroup UID/GID, without opening Caddy storage.
install -d -o 65534 -g 65533 -m 750 turn-certs
install -o 65534 -g 65533 -m 640 "$SOURCE.crt" turn-certs/tls.crt.new
install -o 65534 -g 65533 -m 640 "$SOURCE.key" turn-certs/tls.key.new
mv turn-certs/tls.crt.new turn-certs/tls.crt
mv turn-certs/tls.key.new turn-certs/tls.key
if [ -n "$(docker compose ps -q coturn)" ]; then
    docker compose restart coturn
fi
