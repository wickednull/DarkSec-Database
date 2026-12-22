# Security Policy

DarkSec NIGHTWATCH is a local-first field console. It handles operator records, encrypted notes, radio hardware and position data, so security reports are taken seriously.

## Supported versions

| Version | Supported |
| --- | --- |
| Latest release on `main` (currently 2.3.x) | :white_check_mark: |
| Older releases | :x: — upgrade before reporting if possible |

Fixes land on `main` and ship in the next release. If you are on an older build, reproduce on the latest release first when you can.

## Reporting a vulnerability

**Do not open a public issue.**

Use GitHub's private vulnerability reporting: open the repository's **Security** tab and choose **Report a vulnerability** (Security Advisories). If that is not available to you, contact the maintainer directly through their GitHub profile and ask for a private channel before sharing details.

Include as much of this as you can:

- NIGHTWATCH version, OS, Python version and how you ran it (browser, Electron, LAN mode).
- A clear description of the issue and its impact.
- Exact steps to reproduce, with a minimal proof of concept if possible.
- Relevant logs or errors with secrets, locations and personal data redacted.
- Whether the instance was reachable from the network or only loopback.

Please test only against your own instance and data. Do not access, modify or exfiltrate anyone else's data, and do not run destructive tests against a live deployment.

## What to expect

These are best-effort targets, not guarantees:

- **Acknowledgement** within 7 days.
- **Initial assessment** (severity, scope, next steps) within 14 days.
- A fix and coordinated disclosure as soon as is reasonable for the severity.

You will be credited in the advisory unless you ask to stay anonymous. No bounty is offered.

## In scope

Reports about the code in this repository, including:

- Authentication, token/cookie handling, CSRF, origin/host checks and the security headers.
- The LAN listener and easy-access mode.
- Vault cryptography, key handling, note encryption and encrypted chat history.
- Path traversal, arbitrary file read/write, unsafe subprocess use, command injection.
- The assistant tool bridge, its permissions and rate limits.
- The SDR transmit interlock and ADS-B receiver management.
- The updater, document bundle download/verification and the tile cache.
- Electron shell integration (`main.js`, `preload.js`).
- Any way to make the backend reachable beyond the intended local/trusted-LAN boundary.

## Out of scope

The following are documented design limits or outside the project's control, and are not treated as vulnerabilities by themselves:

- Attacks that require an already compromised OS, root/admin, a keylogger, screen capture or memory forensics.
- Physical access to the machine, disk or backups.
- A weak or reused vault passphrase. There is no recovery key, duress code, remote wipe or secure erase by design.
- The vault not encrypting ordinary records, logs, recordings or documents.
- No idle auto-lock of the vault (manual lock or process exit only).
- Easy LAN access trusting devices on the network **when the operator has enabled it**. There is no account system; do not expose the console to the internet or shared Wi-Fi.
- Third-party feeds, tile providers, map data, Ollama models or bundled documents and their content.
- Denial of service from absurd local inputs without a boundary bypass.
- Missing hardening on a host that is already misconfigured.

If you are unsure whether something is in scope, report it privately anyway.

## Security model, in one paragraph

The API binds to `127.0.0.1` by default. A random per-launch token is exchanged for an HttpOnly cookie; mutating requests require same-origin or a CSRF token; host and origin checks are enforced. LAN access is opt-in, and OPSEC mode disables it. Vault notes use AES-256-GCM with a PBKDF2-HMAC-SHA256 key (600,000 iterations) that lives only in process memory. There is no telemetry. The full model and its limits are documented in the README's *Security model and limits* section.

## Safe harbor

Good-faith research that follows this policy will not be pursued legally. We ask that you give us reasonable time to fix the issue before public disclosure, and that you keep the details private until an advisory is published.
