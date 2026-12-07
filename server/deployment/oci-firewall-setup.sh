#!/usr/bin/env bash
set -euo pipefail

# Oracle Cloud Always Free (OCI) host-OS firewall configuration for Ubuntu/Debian VMs.
# IMPORTANT: OCI Ubuntu images include default iptables INPUT REJECT rules that block
# traffic even when OCI VCN Ingress Rules are open. Run this script as root/sudo.

for port in 80 443 3478 5349; do
  iptables -C INPUT -p tcp --dport "$port" -j ACCEPT 2>/dev/null || iptables -I INPUT 5 -p tcp --dport "$port" -j ACCEPT
done

iptables -C INPUT -p udp --dport 3478 -j ACCEPT 2>/dev/null || iptables -I INPUT 5 -p udp --dport 3478 -j ACCEPT
iptables -C INPUT -p udp --dport 49160:49260 -j ACCEPT 2>/dev/null || iptables -I INPUT 5 -p udp --dport 49160:49260 -j ACCEPT

if command -v netfilter-persistent >/dev/null 2>&1; then
  netfilter-persistent save
elif command -v service >/dev/null 2>&1; then
  service netfilter-persistent save || true
fi

if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then
  ufw allow 80/tcp comment 'Caddy ACME HTTP'
  ufw allow 443/tcp comment 'Deskany Signaling WSS'
  ufw allow 3478/udp comment 'STUN/TURN UDP'
  ufw allow 3478/tcp comment 'STUN/TURN TCP'
  ufw allow 5349/tcp comment 'TURNS TLS'
  ufw allow 49160:49260/udp comment 'coturn media relay range'
fi

echo "OCI host firewall ports opened for Deskany signaling + coturn."
