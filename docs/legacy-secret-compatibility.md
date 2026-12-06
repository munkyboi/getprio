# Legacy shared-secret compatibility

Existing installations that historically derived CSRF, MFA encryption, MFA
recovery-code hashes and developer API-key hashes from `JWT_SECRET` can opt in
to `LEGACY_SHARED_SECRET_COMPATIBILITY=true` as a temporary transition mode.
The JWT secret must still satisfy the production strength check, and all four
dedicated settings must be absent. The backend warns on startup. The default
remains strict: production-like environments require all five secrets to be
strong and distinct.

This mode retains the risks of using one secret for multiple purposes. It does
not rotate a secret, migrate stored data, or verify a deployment's current
configuration. Do not change the JWT secret or switch to dedicated MFA or API
key secrets until a separately reviewed migration preserves existing factors,
recovery codes and API keys, with a verified rollback. Existing sessions and
other JWT-derived features must also be assessed. A partial configuration
fails startup rather than silently changing cryptographic identities.

Before enabling this mode on an existing deployment, independently verify its
effective configuration and existing data dependencies without exposing secret
values. Test the exact release and rollback on isolated infrastructure; use a
controlled release and verify health and authenticated flows afterward.
