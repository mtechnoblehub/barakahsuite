# Deploying to AWS

The whole platform runs on one AWS Lightsail server: the API (with the background jobs), the four web apps, Postgres,
Redis, the ClamAV virus scanner, and Caddy in front for HTTPS. Uploaded documents and nightly database backups go to S3.
The files are in [infra/server](../infra/server); releases go out from GitHub Actions ([deploy.yml](../.github/workflows/deploy.yml)).

| Address                | App                   |
| ---------------------- | --------------------- |
| `DOMAIN`, `www.DOMAIN` | public site           |
| `app.DOMAIN`           | business app          |
| `api.DOMAIN`           | API                   |
| `admin.DOMAIN`         | staff admin console   |
| `partners.DOMAIN`      | partner hub           |

## What it costs

| Item                                                     | Per month (list price)   |
| -------------------------------------------------------- | ------------------------ |
| Lightsail Linux server, 4 GB / 2 vCPU / 80 GB SSD        | US$24                    |
| Static IP, while attached to the server                  | free                     |
| Data transfer: 4 TB is included in the server's price    | free                     |
| S3: uploads and backups, a few GB                        | under US$1               |
| Lightsail automatic snapshots (optional, recommended)    | about US$0.05 per GB kept |

**What one server means.** There is no second copy running. If the server fails, the platform is down until it's
restored from the last nightly backup, so up to a day of data can be lost. With 4 GB of memory and the virus scanner
taking about 1.3 GB, the server runs near its limit. If it's slow or services restart (`docker compose ps` shows the
restarts), move to the 8 GB plan (US$44): take a snapshot, then create a bigger server from it in Lightsail.

## 1. AWS: two S3 buckets and two keys

Use region **eu-central-1 (Frankfurt)** for everything.

1. **S3 > Create bucket** `barakah-uploads-<something unique>`. Keep "Block all public access" on. Turn **versioning** on.
2. **S3 > Create bucket** `barakah-backups-<something unique>`. Keep public access blocked. Under **Management**, add a
   lifecycle rule that deletes objects older than 30 days.
3. **IAM > Users > Create user** `barakah-app`, with no console access. Attach an inline policy that allows only
   `s3:GetObject`, `s3:PutObject` and `s3:DeleteObject` on `arn:aws:s3:::barakah-uploads-…/*`, plus `s3:ListBucket` on
   `arn:aws:s3:::barakah-uploads-…`. Create an access key ("Application running outside AWS"). It goes in `api.env`.
4. **IAM > Users > Create user** `barakah-backup`, with an inline policy that allows only `s3:PutObject` on
   `arn:aws:s3:::barakah-backups-…/*`. Create an access key. It goes in `.env`.

Because the backup key can only add files, a stolen server can't delete the backups.

## 2. The server

1. **Lightsail > Create instance** in Frankfurt (eu-central-1). Choose **Linux/Unix > OS only > Ubuntu 24.04 LTS** and the
   **US$24 plan (4 GB, 2 vCPUs, 80 GB)**. Use a dual-stack plan, not IPv6-only, and keep the standard (x86) type: the virus
   scanner has no ARM build.
2. **Networking > Create static IP** and attach it to the server.
3. **Networking > IPv4 firewall**: allow **SSH (22)**, **HTTP (80)** and **HTTPS (443)**. Remove anything else.
4. Optional but recommended: **Snapshots > Automatic snapshots: on**.

## 3. The domain on Zoho

In Zoho's DNS manager for the domain, add **A records** pointing at the static IP for: `@`, `www`, `app`, `api`,
`admin`, `partners`. Use a short TTL (300 seconds) until the move is finished.

- Remove any old records for those names that point at the old hosts (Render, Netlify).
- **Leave the MX, SPF and DKIM records alone** if the company's e-mail runs on Zoho Mail.
- Check from your computer that each name answers with the static IP: `dig +short app.DOMAIN`. Caddy can only get a
  certificate for a name that already points at the server.

## 4. Prepare the server

From your computer:

```bash
scp infra/server/scripts/setup.sh ubuntu@STATIC_IP:~
ssh ubuntu@STATIC_IP 'sudo bash setup.sh'
```

`setup.sh` adds 4 GB of swap, installs Docker, turns on automatic security updates, creates `/opt/barakah`, and schedules
the nightly backup at 02:00 UTC. Sign out and back in afterwards.

## 5. The two settings files

On the server, in `/opt/barakah`, create `.env` from [env.example](../infra/server/env.example) and `api.env` from
[api.env.example](../infra/server/api.env.example). Then run `chmod 600 .env api.env`.

**Copy `JWT_SECRET`, `PLATFORM_JWT_SECRET` and `TOTP_ENC_KEY` exactly from the old host.** A new `TOTP_ENC_KEY` makes
every two-step sign-in set up so far unreadable, and new JWT secrets sign everyone out. Copy the Paystack and ZeptoMail
keys as well. The database passwords can be new: make each one with `openssl rand -hex 24`.

## 6. GitHub

1. Make a key that is used only for deploying: `ssh-keygen -t ed25519 -f barakah-deploy -N ''`. Add `barakah-deploy.pub`
   to `/home/ubuntu/.ssh/authorized_keys` on the server.
2. **Settings > Environments > New environment** `production`. Add these secrets:
   - `SERVER_HOST`: the static IP
   - `SERVER_SSH_KEY`: the contents of `barakah-deploy` (the private half)
   - `SERVER_KNOWN_HOSTS`: the output of `ssh-keyscan -t ed25519 STATIC_IP`
3. **Settings > Secrets and variables > Actions > Variables**: add `DOMAIN` (for example `barakahsuite.com`, with no
   `https://`).
4. Set `IMAGE_PREFIX` in the server's `.env` to `ghcr.io/<repository owner in lower case>/barakah`.

## 7. First release, and moving the data across

Do this when hardly anyone is using the platform. Tell users beforehand.

1. **Actions > Deploy > Run workflow.** This builds the images and starts everything on an empty database. Open
   `https://api.DOMAIN/health/ready` to check it answers.
2. **Stop writes on the old host.** Suspend its API service, so nothing changes after the copy.
3. **Copy the database.** In the old host's database settings, allow the static IP to connect. Then on the server run:
   ```bash
   cd /opt/barakah
   docker compose exec -T postgres pg_dump "OLD_EXTERNAL_DATABASE_URL" --format=custom > backups/old-host.dump
   ./scripts/restore.sh backups/old-host.dump
   ```
4. **Copy the uploaded files** from Cloudflare R2 to the new S3 bucket. On the server:
   ```bash
   mkdir -p ~/r2 && docker run --rm -v ~/r2:/data -e AWS_ACCESS_KEY_ID=R2_KEY -e AWS_SECRET_ACCESS_KEY=R2_SECRET \
     amazon/aws-cli s3 sync s3://R2_BUCKET /data --endpoint-url https://ACCOUNT_ID.r2.cloudflarestorage.com --region auto
   docker run --rm -v ~/r2:/data -e AWS_ACCESS_KEY_ID=APP_KEY -e AWS_SECRET_ACCESS_KEY=APP_SECRET \
     amazon/aws-cli s3 sync /data s3://barakah-uploads-… --region eu-central-1
   rm -rf ~/r2
   ```
   The file names stay the same, so the database's references to them still work. To stay on R2 for now instead, put
   R2's values in `api.env` (`S3_ENDPOINT`, `S3_REGION=auto`, its bucket and key) and skip this step.
5. **Update the outside services:**
   - Paystack dashboard > Settings > API Keys & Webhooks: webhook URL `https://api.DOMAIN/webhooks/paystack`
   - Google Cloud Console, only if Google sign-in is used: add `https://api.DOMAIN/auth/google/callback` as an
     authorised redirect URI
6. **Check:** sign in on `app.`, `admin.` and `partners.`, open a few records, upload a document, and run
   `./scripts/backup.sh` once to see the backup reach S3.
7. **Shut the old host down** after a few days without problems. Keep `backups/old-host.dump` somewhere safe first.

## Day to day

```bash
cd /opt/barakah
docker compose ps                     # what is running, and how often each service has restarted
docker compose logs -f --tail 100 api # follow one service's log
docker compose restart web            # restart one service
free -h && docker stats --no-stream   # memory, overall and per service
```

- **Release:** Actions > Deploy > Run workflow.
- **Roll back:** `./scripts/deploy.sh <an earlier commit's full SHA>`. Images from the past week are kept on the server.
  Migrations only go forward, so this works only while the newer database changes are additive.
- **Back up now:** `./scripts/backup.sh`
- **Restore a backup:** copy it into `backups/` (from S3 if needed), then run `./scripts/restore.sh backups/<file>.dump`.
- **Losing the server:** create a new one (steps 2 and 4, or from a snapshot), move the static IP to it, put back `.env`
  and `api.env`, run the Deploy workflow, then restore the newest backup from S3.
