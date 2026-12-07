# AWS deployment evidence — 18 November 2026

Region: `ap-southeast-2` (Sydney). AWS CLI profile: `deskany`.

| Resource | Value |
| --- | --- |
| CloudFormation stack | `deskany-relay` |
| EC2 instance | `i-03f8f757147bfd111` |
| Instance type | `t3.micro`, standard CPU credits |
| Stable public IPv4 | `3.24.50.230` |
| Client relay URL | `wss://3-24-50-230.sslip.io/relay` |
| Health URL | `https://3-24-50-230.sslip.io/healthz/v2` |
| Artifact bucket | `deskany-relay-artifacts-191014622660-ap-southeast-2` |
| Relay access key | Encrypted Parameter Store value at `/deskany/relay/access-key` |
| Deployed relay source archive SHA-256 | `9b9694d79f1043af450ae6e41fbf8cf40193e1ffb99f139a9907dd406f8e6469` |

Infrastructure creation completed. Application readiness and public protocol checks
are being verified; this record will be updated with their exact results.

## Local checks

- `npm test`: **40 passed, 0 failed**, Node 24.21.0.
- Deployment Python parsed successfully; bootstrap shell passed `bash -n`.
- Public smoke-check JavaScript files passed `node --check`.
- CloudFormation accepted the deployment template and created the stack.

## Operations and limits

See [AWS deployment instructions](../server/deployment/aws/README.md) for connecting,
retrieving the key privately, updating the application, and removing the resources.
This is a single-server deployment; it has no failover. AWS credits cover eligible
usage only while available. Storage and an allocated Elastic IP still incur usage
when the instance is stopped. The temporary hostname relies on sslip.io DNS.

Public protocol verification does not establish native macOS/Windows/Linux capture,
interactive session acceptance, or TURN success on every external network. The
17 November baseline in [VALIDATION.md](VALIDATION.md) remains a historical record.
