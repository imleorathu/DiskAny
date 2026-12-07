# Deskany Signaling + coturn VPS Deployment Guide

This directory contains production deployment configurations for Deskany's signaling server (Node.js + Caddy TLS) and STUN/TURN relay (`coturn`), including an **Oracle Cloud Always Free (OCI)** setup.

## 1. Required DNS Records

Point your domain(s) to your VPS/OCI Reserved Public IPv4:
- **Dual-domain**: `signal.example.com` → `A` → `<PUBLIC_IP>` and `turn.example.com` → `A` → `<PUBLIC_IP>` (`CADDY_SITES=signal.example.com, turn.example.com`).
- **Single-domain (ideal for free DNS/OCI)**: `deskany.example.com` → `A` → `<PUBLIC_IP>` (`RELAY_DOMAIN=deskany.example.com`, `TURN_DOMAIN=deskany.example.com`, `CADDY_SITES=deskany.example.com`).

## 2. Firewall Ports (Cloud Security List / NSG + Host OS)

Open these inbound rules in your cloud provider firewall **and** inside the VM OS:

| Port Range | Protocol | Source | Purpose |
| --- | --- | --- | --- |
| `80` | TCP | `0.0.0.0/0` | Caddy Let's Encrypt ACME HTTP-01 challenge & HTTPS redirect |
| `443` | TCP | `0.0.0.0/0` | Deskany WSS signaling (`wss://<domain>/relay`) & health checks |
| `3478` | UDP & TCP | `0.0.0.0/0` | STUN & TURN (`turn:<domain>:3478`) |
| `5349` | TCP | `0.0.0.0/0` | TURNS over TLS (`turns:<domain>:5349?transport=tcp`) |
| `49160–49260` | UDP | `0.0.0.0/0` | coturn media relay allocation range |

Keep port `8787` closed externally; Caddy proxies `/relay`, `/healthz`, and `/healthz/v2` to Node locally.

## 3. Oracle Cloud Always Free (OCI) Deployment

Oracle Cloud Compute instances (VM.Standard.A1.Flex ARM64 or VM.Standard.E2.1.Micro) have two OCI-specific behaviors:
1. **1:1 NAT (`external-ip`)**: The VM's VNIC only sees a private `10.x.x.x` address. You **must** pass `TURN_EXTERNAL_IP=<OCI_PUBLIC_IP>/<VM_PRIVATE_IP>` so `coturn` advertises your public IP in `XOR-RELAYED-ADDRESS`.
2. **Two Firewalls**: You must open ports in **both** the OCI Console (**Networking → Virtual Cloud Networks → Security Lists / NSGs → Ingress Rules**) and the VM's **`iptables`** (OCI Ubuntu ships with default `REJECT` rules in `iptables` INPUT!).

### OCI Step-by-step:

1. Create an OCI Always Free VM (Ubuntu 24.04 ARM64 or x64) and attach a Reserved Public IP.
2. Add the Ingress Rules from Section 2 to your OCI VCN Security List (or NSG).
3. SSH into the OCI VM, clone/copy Deskany, and open OS firewall ports:
   ```sh
   sudo bash server/deployment/oci-firewall-setup.sh
   ```
4. Find the VM's private IP (`hostname -I | awk '{print $1}'`) and copy the OCI template:
   ```sh
   cp .env.oci.example .env
   openssl rand -hex 32   # generate RELAY_ACCESS_KEY and TURN_SHARED_SECRET
   ```
   Edit `.env` with your domain, secrets, and `TURN_EXTERNAL_IP=<OCI_PUBLIC_IP>/<VM_PRIVATE_IP>`.
5. Start the stack with Docker Compose:
   ```sh
   docker compose up -d --build
   ```
6. Wait ~10s for Caddy to issue the Let's Encrypt certificate, then restart `coturn` once so port `5349` (`turns:`) loads the TLS cert:
   ```sh
   docker compose restart coturn
   curl --fail https://<your-domain>/healthz/v2
   ```
7. In Deskany (macOS / Electron):
   - Set **Signaling / Relay server** to `wss://<your-domain>/relay`
   - Enter your `RELAY_ACCESS_KEY`
   - Click **Go Online**
   - Test **Auto** (Direct P2P preferred) and **Force TURN relay (dev)** to verify `TURN Relay (relay ↔ ...)` in the connection diagnostics bar.

## 4. Generic Docker / Native Ubuntu Deployment

For non-NAT VPS providers, copy `.env.example` to `.env`, run `sudo bash server/deployment/ufw-setup.sh`, and run `docker compose up -d --build`. For native systemd without Docker, install `coturn` and `caddy`, render `/etc/turnserver.conf` from `server/coturn/turnserver.conf.template`, and install `server/deployment/systemd/deskany-signaling.service`.
