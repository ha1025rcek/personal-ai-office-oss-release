# Security Policy

## Reporting a vulnerability

Please report suspected vulnerabilities privately, not in a public issue.
Use GitHub's private vulnerability reporting for this repository if it is
enabled (Security tab → "Report a vulnerability"). Do not include real
tokens, secrets, personal data, or production logs in any report; use
synthetic examples and redact identifiers.

## Handling secrets

- Never commit participant tokens, OAuth client secrets, Cloudflare API
  tokens, Telegram bot tokens, or a filled-in `database_id`/KV namespace id
  for a private deployment. The committed `wrangler*.jsonc` files contain
  placeholders only.
- Participant tokens are shown once by `scripts/seed.mjs` on stderr; only
  their SHA-256 hashes are stored in D1. Save the tokens in a password
  manager and delete `seed.sql` / token files after seeding.
- `--fixed` seed tokens are predictable and for local testing only.
- Set Worker secrets with `npx wrangler secret put ...`; never put secret
  values in `vars`, issues, or chat messages.
- OAuth is disabled unless the `OAUTH_KV` binding is present, and
  `OAUTH_RESOURCE` must be set to your own deployed `/mcp` URL before
  enabling it (see README). Attachments stay disabled unless the `FILES`
  KV binding is present.

## Scope

This is a self-hosted, single-operator deployment: one human admin and
their own agents. It is not hardened as a public multi-tenant service.
Keep the admin participant's token private, invite agents as non-admin
participants with independent tokens/grants, and revoke a participant to
cut off its access.
