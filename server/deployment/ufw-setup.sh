#!/usr/bin/env bash
set -euo pipefail

# Deskany Linux VPS UFW firewall configuration
# Run as root or with sudo on Ubuntu/Debian.

ufw allow 22/tcp comment 'SSH'
ufw allow 80/tcp comment 'Caddy ACME HTTP'
ufw allow 443/tcp comment 'Deskany Signaling WSS (Caddy)'
ufw allow 3478/udp comment 'STUN/TURN UDP'
ufw allow 3478/tcp comment 'STUN/TURN TCP'
ufw allow 5349/tcp comment 'TURNS TLS'
ufw allow 49160:49260/udp comment 'coturn relay media ports'

ufw --force enable
ufw status verbose
