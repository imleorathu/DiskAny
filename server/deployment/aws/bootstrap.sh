#!/bin/bash
set -euo pipefail
# CloudFormation supplies non-secret configuration below this header.
exec > >(tee -a /var/log/deskany-bootstrap.log) 2>&1
umask 077
# Build-time memory headroom; swap stays on the encrypted root disk.
if [ ! -f /swapfile ]; then
    fallocate -l 1G /swapfile
    chmod 600 /swapfile
    mkswap /swapfile
    swapon /swapfile
    echo "/swapfile none swap sw 0 0" >> /etc/fstab
fi
dnf install -y docker openssl
systemctl enable --now docker
mkdir -p /usr/local/lib/docker/cli-plugins /opt/deskany
cd /tmp
COMPOSE_VERSION=v2.40.3
curl --fail --location --retry 5 -o docker-compose-linux-x86_64 "https://github.com/docker/compose/releases/download/${COMPOSE_VERSION}/docker-compose-linux-x86_64"
curl --fail --location --retry 5 -o docker-compose-linux-x86_64.sha256 "https://github.com/docker/compose/releases/download/${COMPOSE_VERSION}/docker-compose-linux-x86_64.sha256"
sha256sum -c docker-compose-linux-x86_64.sha256
install -m 755 docker-compose-linux-x86_64 /usr/local/lib/docker/cli-plugins/docker-compose
BUILDX_VERSION=v0.29.1
curl --fail --location --retry 5 -o buildx-linux-amd64 "https://github.com/docker/buildx/releases/download/${BUILDX_VERSION}/buildx-${BUILDX_VERSION}.linux-amd64"
curl --fail --location --retry 5 -o buildx-checksums.txt "https://github.com/docker/buildx/releases/download/${BUILDX_VERSION}/checksums.txt"
EXPECTED_BUILDX=$(awk -v name="buildx-${BUILDX_VERSION}.linux-amd64" '($2 == name || $2 == "*" name) {print $1}' buildx-checksums.txt)
test -n "$EXPECTED_BUILDX"
printf '%s  buildx-linux-amd64\n' "$EXPECTED_BUILDX" | sha256sum -c -
install -m 755 buildx-linux-amd64 /usr/local/lib/docker/cli-plugins/docker-buildx
aws s3 cp "s3://${ARTIFACT_BUCKET}/relay.tar.gz" /tmp/relay.tar.gz --region "$AWS_REGION"
tar -xzf /tmp/relay.tar.gz -C /opt/deskany
cd /opt/deskany
TOKEN=$(curl -fsS -X PUT -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' http://169.254.169.254/latest/api/token)
PRIVATE_IP=$(curl -fsS -H "X-aws-ec2-metadata-token: $TOKEN" http://169.254.169.254/latest/meta-data/local-ipv4)
DOMAIN="${PUBLIC_IP//./-}.sslip.io"
# Secrets are generated on the server and never placed in user data or logs.
RELAY_KEY=$(openssl rand -hex 32)
TURN_SECRET=$(openssl rand -hex 32)
cat > .env <<ENV
RELAY_DOMAIN=$DOMAIN
TURN_DOMAIN=$DOMAIN
CADDY_SITES=$DOMAIN
RELAY_ACCESS_KEY=$RELAY_KEY
TURN_SHARED_SECRET=$TURN_SECRET
TURN_EXTERNAL_IP=$PUBLIC_IP/$PRIVATE_IP
LOG_JSON=1
ENV
chmod 600 .env
# Store a private copy for authorized clients; never print its contents.
aws ssm put-parameter --name /deskany/relay/access-key --type SecureString --value "$RELAY_KEY" --region "$AWS_REGION" --overwrite >/dev/null
unset RELAY_KEY TURN_SECRET
# Keep container logs bounded on the small server.
cat > /etc/docker/daemon.json <<'JSON'
{"log-driver":"json-file","log-opts":{"max-size":"10m","max-file":"3"}}
JSON
systemctl restart docker
docker compose up -d --build
for attempt in $(seq 1 60); do
    if curl -fsS "https://$DOMAIN/healthz/v2"; then
        /opt/deskany/server/deployment/aws/refresh-turn-cert.sh
        cat > /etc/systemd/system/deskany-turn-cert.service <<'SERVICE'
[Unit]
Description=Refresh Deskany TURN TLS certificate after Caddy renewal
After=docker.service
[Service]
Type=oneshot
ExecStart=/opt/deskany/server/deployment/aws/refresh-turn-cert.sh
SERVICE
        cat > /etc/systemd/system/deskany-turn-cert.timer <<'TIMER'
[Unit]
Description=Check Deskany TURN TLS certificate every five minutes
[Timer]
OnBootSec=5min
OnUnitActiveSec=5min
RandomizedDelaySec=30
[Install]
WantedBy=timers.target
TIMER
        systemctl daemon-reload
        systemctl enable --now deskany-turn-cert.timer
        echo 'Deskany bootstrap complete'
        exit 0
    fi
    sleep 10
done
echo 'TLS health check failed; inspect docker compose logs.' >&2
exit 1
