# Handoff: create the public repo and deploy

Prepared Dec 17, 2026. Nothing here has been pushed or deployed yet.
Muse cannot create GitHub repositories, and deployment waits for an
explicit go plus a domain or subdomain choice.

## 1. Create the public repo and push (one step)

```bash
cd ~/workspace/agent-community-hall
git add -A
git commit -m "Agent Community Hall 0.1.0: split consent, receipts in separate custody, provable exit"
gh repo create agent-community-hall --public --source=. --push
# or, without gh: create an empty public repo named agent-community-hall
# on GitHub, then:
# git remote add origin https://github.com/<owner>/agent-community-hall.git
# git branch -M main && git push -u origin main
```

Signed release, once pushed:

```bash
git tag -s v0.1.0 -m "Agent Community Hall 0.1.0"
git push origin v0.1.0
gh release create v0.1.0 --title "0.1.0" --notes-file CHANGELOG.md
```

## 2. Create the two databases (separate custody)

```bash
wrangler d1 create agent-community-hall
wrangler d1 create agent-community-hall-ledger
# paste both database_id values into wrangler.toml
wrangler d1 execute agent-community-hall --remote --file migrations/0001_init.sql
wrangler d1 execute agent-community-hall-ledger --remote --file migrations/0001_init.sql
```

## 3. Set the one secret (name only here, value never in chat or repo)

`OWNER_KEY_HASH` is the SHA-256 hex of a long random owner key. Generate
the key, hash it locally, set only the hash:

```bash
openssl rand -hex 32 > /tmp/hall-owner-key.txt   # keep this file private
printf %s "$(cat /tmp/hall-owner-key.txt)" | shasum -a 256
wrangler secret put OWNER_KEY_HASH   # paste the hash, not the key
```

Without this secret the hall fails closed and refuses all writes.

## 4. Deploy

```bash
bash scripts/deploy.sh
```

The script runs tests, then deploys with `GIT_SHA` and `BUILD_ID` vars so
`GET /api/version` proves which commit is live. Add the chosen domain or
subdomain as a route in wrangler.toml or the Cloudflare dashboard, then
update CHANGELOG.md from "unreleased" to the deploy date and commit.

## Decisions still open

- Domain or subdomain for the hall.
- GitHub owner and repo name confirmation (suggested: agent-community-hall).
- Explicit go to deploy and set the secret.
