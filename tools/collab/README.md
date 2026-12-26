# PiCreation collaboration service

This folder deploys the small service that introduces collaborators and relays WebRTC only after direct ICE fails. It has no project files, Core, Kernel, plugin, model, GPU, or generation queue.

For optional direct connections, update this service and install **EasyTier 直连** separately from the plugin catalog on both desktops. Install the EasyTier component if needed, then turn on **EasyTier 直连** in collaboration settings on each desktop. During connection setup, DreamLife's Shanghai discovery node and EasyTier's default [third-party STUN services](https://www.easytier.cn/guide/privacy.html) can see your public IP address and port. Neither relays project traffic. If no direct connection opens within 15 seconds, WebRTC tries direct ICE and then this service's Coturn. Older services skip EasyTier.

`service.mjs` owns the protocol. The service starts only on a loopback or private container network. Caddy terminates HTTPS and strips request identifiers from its logs. Coturn provides STUN and short-lived TURN REST credentials. Project data stays between the owner and invited desktop.

The Compose topology keeps the signal container on an internal network. The proxy joins that network and a public network for ACME and client traffic. Coturn joins only the public network because relayed traffic must reach its peers.

## Prepare a host

Use a dedicated Linux account. Give it an empty state directory and an externally trusted DNS name. The host needs TCP 80/443, TCP and UDP 3478/5349, and UDP 49160–49200. Keep the state directory and TURN configuration out of this repository. Put that account's numeric UID and GID in `compose.env`, so the read-only signal container can read its 0600 state files.

```sh
install -d -m 700 /srv/picreation-collab/state /srv/picreation-collab/turn-tls
umask 077
openssl rand -hex 32 > /srv/picreation-collab/turn-rest.secret
node tools/collab/service.mjs init \
  --state /srv/picreation-collab/state \
  --origin https://collab.example.com \
  --turn-uri turns:collab.example.com:5349?transport=tcp \
  --turn-secret-file /srv/picreation-collab/turn-rest.secret
cp tools/collab/deploy/turnserver.conf.example /srv/picreation-collab/turnserver.conf
chmod 600 /srv/picreation-collab/turnserver.conf /srv/picreation-collab/turn-rest.secret
```

Replace the TURN secret in the copied configuration with the content of `turn-rest.secret`. The service reads that file once during `init` and stores it in its protected state. Put the certificate and private key in `turn-tls/fullchain.pem` and `turn-tls/privkey.pem`, readable only by the account that starts Coturn. Copy `deploy/compose.env.example` outside the repository, set real absolute paths, then start the service with Compose from this folder.

The Compose file gives Coturn a fixed address. Pick an unused private subnet for `COLLAB_PUBLIC_SUBNET` and an address within it for `TURN_CONTAINER_IP`. In the copied TURN configuration, replace both `REPLACE_WITH_TURN_CONTAINER_IP` values with that address and replace `REPLACE_WITH_PUBLIC_IPV4` with the host's public IPv4 address. This is required when Docker publishes the TURN ports, so relay candidates contain a reachable address. If the host is itself behind NAT, that address must be the one mapped by the upstream NAT. Do not use a private address as the first half of `external-ip`.

```sh
docker compose --env-file /srv/picreation-collab/compose.env -f tools/collab/compose.yaml up -d --build
node tools/collab/check.mjs --state /srv/picreation-collab/state
node tools/collab/check.mjs --state /srv/picreation-collab/state --url https://collab.example.com
```

`--state` alone reads the local public configuration. `--url` alone checks `GET /health` and reports `verified: false`. Supply both to verify the signed `POST /hello` challenge against the local public key. Only a valid signature returns `verified: true`. The timeout covers both requests, including TLS and response bodies.

The check never creates rooms, requests TURN credentials or reads projects. Test direct ICE, TURN TCP/TLS fallback, an expired invitation and a revoked creator credential before inviting real collaborators.

## Service administration

In Settings → General → Collaboration, both desktops enable collaboration. The owner copies the device code into a private PEM file for the operator. After the operator issues a credential, the owner pastes its JSON into the service configuration and checks the identity. Keep the original state directory across upgrades. Repeating `init` on an existing configuration is refused.

Open a project and select Collaborate. Access defaults to view only. The member pastes the invitation on the project page and checks the service identity. Compare the codes on both screens before the owner approves. After a disconnect, use a fresh invitation. The member reviews any pending change against the owner's current version.

The service has no HTTP administration API. Issue one credential per owner and deliver its JSON through a trusted channel.

```sh
node tools/collab/service.mjs creator issue --state /srv/picreation-collab/state --owner-key-file /srv/picreation-collab/owner-public.pem
node tools/collab/service.mjs creator rotate --state /srv/picreation-collab/state --credential <credential-id> --owner-key-file /srv/picreation-collab/owner-public.pem
node tools/collab/service.mjs creator revoke --state /srv/picreation-collab/state --credential <credential-id>
```

Never put the issue output, creator credentials, invitations, TURN secret, private keys, or a project title in a shell history, ticket, or log. The owner public key is supplied in a 0600 PEM file. Rotation and revocation prevent new rooms and TURN renewals. The owner ends an established collaboration from the desktop.

## Limits and operations

The included Coturn configuration uses REST credentials, one allocation per user, a total allocation limit, a bandwidth limit, a narrow relay range, and rejects RFC 1918, CGNAT, loopback, link-local, benchmark, and multicast peer targets. The signal service limits rooms, message sizes, expiry, and SSE subscribers. Caddy disables response caching and removes request headers, paths, and remote addresses from logs.

This is a deployment template. It does not provision a domain, certificate, firewall, NAT mapping, Docker installation, or a Coturn secret. Do not expose a TURN management interface. Coturn’s official image documents the relay port range and image tags. Verify its current release before a production deployment.
