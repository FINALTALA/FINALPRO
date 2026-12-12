# VIA data handover (2026-12-12)

Database copies, training data, models and scripts for VIA. Large files are stored with Git LFS under `data/`; `SHA256SUMS` lists all of them.

**Keep this repository private.** See `NOTICE.md` for data licences.

## What is here

| Path | Content |
|---|---|
| `prisma/` | Prisma schema and migrations, one folder per code version |
| `db/` | Expected row count of every table in every database |
| `training/` | Training, evaluation and data-preparation scripts, with locked environments |
| `scripts/` | Database restore script |
| `data/` | Databases, datasets, models and results (Git LFS) |
| `licenses/` | Licence texts and source credits |
| `EXCLUDED.md` | What was left out, and why |

## Download

```bash
git lfs install
git clone --branch data-handoff <repository URL>
cd VIA-company-data
git lfs pull
sha256sum -c SHA256SUMS
```

## Data files

Databases are in `data/databases`, datasets in `data/datasets`, models and results in `data/models`.

| File | Content | Restore |
|---|---|---|
| `via_main.dump` | Main app database, 43 migrations (`prisma/main-repo`) | below |
| `via_partner_catalog.dump` | Widest clean product catalogue, 79 migrations (`prisma/integration-partner`) | below |
| `via_v1_partner.dump` | V1 partner database, mostly taxonomy data, 90 migrations (`prisma/released-v1`) | below |
| `via_acceptance_demo.dump` | Acceptance demo with orders and reviews, 85 migrations (`prisma/released-v1`, first 85) | below |
| `via_lab_v2_empty.dump` | Newest schema, reference data only, 108 migrations (`prisma/lab-v2-unreleased`) | below |
| `glami-train-validation.tar.gz` | Training batches of 500 to 8000 models, and validation | `tar -xzf` |
| `glami-LOCKED-TEST.tar.gz` | Locked test set. Never train or tune on it | `tar -xzf` |
| `v1-synthetic-abo-shf.tar.gz` | Older v1 data: simulated stores over ABO and second-hand fashion items | `tar -xzf` |
| `engine-v1.tar.gz`, `engine-v2.tar.gz` | Trained matching engines | `tar -xzf` |
| `training-results.tar.gz` | Validation and locked-test results, training logs and reports | `tar -xzf` |
| `demo-product-images.tar.gz` | Product photos the databases point to | extract into `apps/web/public` |

All stores, customers and orders in these databases are demo or test data. They are not production records.

## Restore a database

Needs Docker and Bash (Git Bash on Windows).

```bash
export VIA_RESTORE_PASSWORD=<choose a password>
bash scripts/restore-db.sh data/databases/via_main.dump via_main
```

The script starts a local PostGIS 16 container called `via-restore` on `127.0.0.1:55500`, restores into a **new** database and compares every table with `db/<name>.counts.txt`. It stops if the database already exists.

With your own PostgreSQL 16 and PostGIS server:

```bash
createdb -T template0 via_main
pg_restore --no-owner --exit-on-error -d via_main data/databases/via_main.dump
```

## Sign-in after a restore

Passwords, one-time codes and sessions were removed, and phone numbers were replaced with fake ones (`+99900…`). No existing account can sign in. Register a new account, or set a password hash made by your own API.

## Use the models

The matching engine is a small scikit-learn model on top of two public image models that are not included. Download them at the pinned revisions in `release/v2-2026.12.12-f9ddcc-r3/config.json`:
- `Marqo/marqo-fashionSigLIP`
- `laion/CLIP-ViT-B-32-laion2B-s34B-b79K`

Python environment: `training/v2-env` (`uv sync --frozen`). Several scripts contain absolute paths under `C:/fpwt/VIA-data`; change them to your own folder.

`model.joblib` files run code when loaded. Load them only after the checksum passes.

**Status:** the v2 engine is lab evidence only. It has not met the production accuracy gate, and automatic linking must stay off.
