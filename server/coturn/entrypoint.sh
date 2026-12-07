#!/bin/sh
set -eu

CONF="/tmp/turnserver.conf"
MAX_BPS="${TURN_MAX_BPS:-1500000}"

sed -e "s|__TURN_SHARED_SECRET__|${TURN_SHARED_SECRET}|g" \
    -e "s|__TURN_DOMAIN__|${TURN_DOMAIN}|g" \
    -e "s|__TURN_MAX_BPS__|${MAX_BPS}|g" \
    /etc/coturn/turnserver.conf.template > "$CONF"

if [ -n "${TURN_EXTERNAL_IP:-}" ]; then
  echo "external-ip=${TURN_EXTERNAL_IP}" >> "$CONF"
else
  echo "WARNING: TURN_EXTERNAL_IP is not set. On Oracle Cloud (1:1 NAT), set TURN_EXTERNAL_IP=<PUBLIC_IP>/<PRIVATE_IP>." >&2
fi

# Locate Caddy's issued ACME certificate for TURN_DOMAIN (or fallback RELAY_DOMAIN)
CERT_BASE="/etc/caddy-certs/caddy/certificates/acme-v02.api.letsencrypt.org-directory"
CERT_DOMAIN=""
if [ -f "${CERT_BASE}/${TURN_DOMAIN}/${TURN_DOMAIN}.crt" ]; then
  CERT_DOMAIN="${TURN_DOMAIN}"
elif [ -n "${RELAY_DOMAIN:-}" ] && [ -f "${CERT_BASE}/${RELAY_DOMAIN}/${RELAY_DOMAIN}.crt" ]; then
  CERT_DOMAIN="${RELAY_DOMAIN}"
fi

if [ -s /etc/deskany-turn-certs/tls.crt ] && [ -s /etc/deskany-turn-certs/tls.key ]; then
  echo "cert=/etc/deskany-turn-certs/tls.crt" >> "$CONF"
  echo "pkey=/etc/deskany-turn-certs/tls.key" >> "$CONF"
elif [ -n "$CERT_DOMAIN" ]; then
  echo "cert=${CERT_BASE}/${CERT_DOMAIN}/${CERT_DOMAIN}.crt" >> "$CONF"
  echo "pkey=${CERT_BASE}/${CERT_DOMAIN}/${CERT_DOMAIN}.key" >> "$CONF"
else
  echo "WARNING: TLS cert for ${TURN_DOMAIN} not yet present; TURNS (5349) disabled until Caddy issues it." >&2
  echo "no-tls" >> "$CONF"
fi

exec turnserver -c "$CONF" --log-file=stdout
