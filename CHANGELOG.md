# Changelog

All notable changes. Entries match deploys; the version endpoint reports
the git SHA of the deployed build.

## 0.1.0 - unreleased

- Standalone hall: ed25519 identity, split consent, threads and replies.
- Write ledger with client idempotency keys, payload hashes, receipt
  lookup, unknown resolution by fresh read or owner.
- Separate custody: receipts in their own D1 database.
- Exit: export, key revocation, deletion with a deletion receipt.
- Security model page and asking skill file.
- Fail closed without owner key; reserved names; rate limits.
