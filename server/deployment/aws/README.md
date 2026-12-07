# AWS relay deployment

This deployment runs the existing Node signaling/relay, Caddy TLS proxy, and coturn
on one Amazon Linux 2023 `t3.micro` instance in `ap-southeast-2`. An Elastic IP gives
it a stable `<dashed-public-ip>.sslip.io` hostname. Public DNS and certificate issuance
must work before clients can connect. This temporary hostname depends on sslip.io;
use your own DNS hostname for a long-lived deployment.

## Create

Prerequisites: authenticated AWS CLI v2, Python 3, a default VPC with a public subnet,
and permissions to create CloudFormation, EC2, IAM, S3, and Parameter Store resources.

```sh
aws login --region ap-southeast-2 --profile deskany
python3 server/deployment/aws/deploy.py --profile deskany --region ap-southeast-2
```

The script uploads only deployment sources to a private encrypted S3 bucket, then
creates the `deskany-relay` CloudFormation stack. It refuses to recreate an existing
active stack. An encrypted 16 GiB gp3 disk stores containers, TLS state, and 1 GiB of swap for build-time memory headroom. Standard CPU-credit mode avoids surplus CPU charges but can throttle sustained workloads. The
instance requires IMDSv2; its metadata hop limit prevents bridge containers from
accessing instance-role credentials. No inbound SSH or Node port is opened.

Public ingress: TCP 80/443 (TLS issuance and signaling), TCP/UDP 3478 (TURN), TCP
5349 (TURN TLS), and UDP 49160–49260 (TURN media). TURN uses generated shared-secret
authentication; signaling requires a separate generated access key. Both secrets
remain in `/opt/deskany/.env` on the encrypted server disk, readable by root only.
The relay access key also resides in Parameter Store as an encrypted SecureString.
The TURN secret is never returned to clients; they receive expiring credentials.

Infrastructure creation and application readiness are separate: CloudFormation can
finish while Docker installs and Caddy requests its certificate. Inspect
`/var/log/deskany-bootstrap.log` through Systems Manager if startup fails.

## Connect

Use `wss://<dashed-public-ip>.sslip.io/relay` in both Deskany clients. Retrieve the
access key in your own terminal and paste it into the relay access key field:

```sh
aws ssm get-parameter --name /deskany/relay/access-key --with-decryption \
  --profile deskany --region ap-southeast-2 --query Parameter.Value --output text
```

Do not put the key into URLs, source files, shared logs, or chat messages.

## Verification

From the project root, run the public smoke checks without printing the access key:

```sh
TURN_PUBLIC_IP=3.24.50.230 node server/deployment/aws/verify.mjs wss://3-24-50-230.sslip.io/relay
```

The script uses the `deskany` profile and Sydney Region. It exercises health, TLS,
relay authentication, v1 encrypted synthetic payload delivery, v2 registration and
signaling, and authenticated TURN allocations over UDP, TCP, and TLS. It does not
capture a real screen or prove WebRTC media delivery.

## Operations

Get the instance ID from the stack:

```sh
aws cloudformation describe-stacks --stack-name deskany-relay \
  --profile deskany --region ap-southeast-2 --query 'Stacks[0].Outputs'
```

Use Systems Manager Run Command (`AWS-RunShellScript`) or its console shell to run:

```sh
cd /opt/deskany
docker compose ps
curl --fail https://<hostname>/healthz/v2
docker compose logs --tail=50 relay caddy coturn
```

After uploading an updated source archive to the stack's artifact bucket, use SSM
to fetch `relay.tar.gz`, unpack it in `/opt/deskany`, and run
`docker compose up -d --build`. The archive must exclude `.env` and Caddy volumes.
Do not rerun the entire bootstrap script on an existing server: it generates new
secrets. Restart coturn after Caddy renews/replaces its certificate so it loads the
new certificate. Routine restarts preserve Caddy's Docker volumes.

A single instance has no failover. Restarting or updating it interrupts sessions.
Compute, storage, public IPv4, and bandwidth incur AWS charges or consume credits;
a Free plan does not make these resources indefinitely free. Check AWS Settings >
Billing for credits and plan status. Stopping the instance still incurs storage
and allocated-IP charges.

## Remove

Deleting the stack terminates the server, deletes its disk/TLS state, and releases
the Elastic IP. It does not remove the source artifact bucket or access-key parameter.
Save the artifact bucket name from stack outputs before deleting the stack.

```sh
aws cloudformation delete-stack --stack-name deskany-relay --profile deskany --region ap-southeast-2
aws cloudformation wait stack-delete-complete --stack-name deskany-relay --profile deskany --region ap-southeast-2
aws s3 rb s3://<artifact-bucket> --force --profile deskany --region ap-southeast-2
aws ssm delete-parameter --name /deskany/relay/access-key --profile deskany --region ap-southeast-2
```

Only delete resources belonging to this deployment. Deployment verification is
recorded separately in `docs/AWS-DEPLOYMENT.md`; a passing health check does not
prove live cross-platform capture or every network's TURN behavior.
