# Self-host the internet signaling & TURN relay

Deskany's signaling server (Node.js + Caddy TLS) and STUN/TURN fallback (`coturn`) are prepared for self-hosting on any Linux VPS (including Oracle Cloud Always Free). No inbound ports are required on either client computer.

See [server/README.md](../server/README.md) for full Oracle Cloud Always Free (1:1 NAT + `iptables`) and native Ubuntu `systemd` instructions.

## AWS

For the reproducible EC2 deployment in Sydney, see [AWS deployment instructions](../server/deployment/aws/README.md). It includes a stable IP, temporary TLS hostname, signaling, and TURN. See [deployment evidence](AWS-DEPLOYMENT.md) for the actual public verification results.

## Public TLS + coturn deployment (Docker Compose)

1. Provision a Linux VPS with Docker Engine and the Compose plugin (`docker compose`).
2. Copy this project to your server (`package.json`, `package-lock.json`, `compose.yaml`, `.env.example`, `.env.oci.example`, `relay/`, and `server/`).
3. Point DNS `A` (and optional `AAAA`) records to your server's public IP:
   - Single-domain setup: `deskany.example.com` → `<PUBLIC_IP>`
   - Dual-domain setup: `signal.example.com` and `turn.example.com` → `<PUBLIC_IP>`
4. Open inbound firewall ports in both your cloud security group and host OS (`server/deployment/ufw-setup.sh`, or `server/deployment/oci-firewall-setup.sh` on Oracle Cloud):
   - `80/tcp` (Caddy ACME HTTP-01 TLS issuance & HTTPS redirect)
   - `443/tcp` (Deskany WSS signaling)
   - `3478/udp` & `3478/tcp` (STUN/TURN)
   - `5349/tcp` (TURNS over TLS)
   - `49160–49260/udp` (`coturn` media relay ports)
   - Do **not** expose Node's internal port `8787` publicly.
5. Copy `.env.example` (or `.env.oci.example` on Oracle Cloud) to `.env`, generate two separate secrets with `openssl rand -hex 32`, and fill in your domain(s):

   ```dotenv
   RELAY_DOMAIN=deskany.example.com
   TURN_DOMAIN=deskany.example.com
   CADDY_SITES=deskany.example.com
   RELAY_ACCESS_KEY=your-generated-private-relay-access-key
   TURN_SHARED_SECRET=your-generated-private-turn-secret
   # Required on 1:1 NAT VMs like Oracle Cloud: <PUBLIC_IP>/<PRIVATE_IP>
   TURN_EXTERNAL_IP=
   ```

6. Build and start:

   ```sh
   docker compose up -d --build
   docker compose ps
   curl --fail https://deskany.example.com/healthz/v2
   ```

   Once Caddy obtains TLS certificates, restart `coturn` once so `turns:` on port `5349` loads the certificate:

   ```sh
   docker compose restart coturn
   ```

7. Enter `wss://deskany.example.com/relay` and your `RELAY_ACCESS_KEY` in Deskany on both computers, then click **Go Online**.

## Local development

```sh
npm ci
npm run relay
```

The server binds `127.0.0.1:8787`. Use `ws://127.0.0.1:8787/relay` for clients on the same computer. Public connections require `wss://` with a valid TLS certificate.

For an existing reverse proxy, run `HOST=127.0.0.1 PORT=8787 node relay/server.mjs` and proxy `/relay` (with WebSocket upgrades), `/healthz`, and `/healthz/v2`. Direct deployments require Node 22.12+; the included Dockerfile uses Node 24.

## Updates and shutdown

```sh
docker compose up -d --build
docker compose logs --tail=100 relay coturn
docker compose down
```

Do not delete Caddy's `caddy_data` volume during routine updates; it stores TLS certificate state.
