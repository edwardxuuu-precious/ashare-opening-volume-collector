# Repository Engineering Invariants

This repository runs scheduled market data collectors and publishes private datasets to a versioned AWS S3 bucket (`stock-private-access`). Follow these structural invariants whenever adding or modifying workflows, storage prefixes, or batch runners.

Do **not** hardcode a fixed dollar budget cap in code or docs — spending may legitimately grow as features and data become more valuable. Instead, prevent silent non-linear waste (unbounded version growth, high-frequency tiny PUT storms, and redundant cascade rebuilds).

## 1. Versioned S3 Storage Boundaries
- `DataBucket` has S3 Versioning `Enabled` (`deploy/auth/template.py`). Keep the bucket-wide catch-all `NoncurrentVersionExpiration` rule (`stock-default-old-versions-seven-days`) intact so no future prefix can ever accumulate unbounded overwritten versions.
- When adding a new frequently overwritten state, status, or intermediate checkpoint prefix under `collector/`, add an explicit tighter rule (e.g., `NoncurrentDays: 1, NewerNoncurrentVersions: 3`) in `deploy/auth/template.py`, regenerate `deploy/auth/template.json`, and sync the live `stock-private-access` stack via a Change Set.
- Never add `ExpirationInDays` (current-object deletion) to `data/` or `collector/chips/raw/` without first verifying manifest/replay references (`data/*/manifest.json`, `backend/chips/history.py`).

## 2. Write Frequency × Object Size Discipline
- Separate high-frequency leases/heartbeats (tiny objects renewed every ~45s) from multi-MB state checkpoints (`backend/chips/runner.py`). Throttle large state file writes to minutes / hundreds of items.
- Never write `per-stock × per-step` tiny objects to S3 (thousands of PUT/GET calls per run). Compute intermediate chains in memory and seal batched chunks (e.g., 64 stocks per chunk as in `backend/chips/concentration_two_runner.py`).

## 3. Idempotent Batch Jobs & Cascade Awareness
- Retry transient upstream transport failures in place within the same `dataset_id`; do not rebuild a full-market dataset because a handful of symbols failed transiently or remain unrecoverable/unknown (`tooling/chip_followup_guard.py`, `backend/chips/runner.py`).
- Before adding or changing `workflow_run` triggers in `.github/workflows/*.yml`, account for downstream fan-out multipliers: an extra upstream run triggers every dependent workflow and repeats S3 reads.

## 4. Cross-Cloud Egress & Packaging Contracts
- GitHub Actions runs outside AWS, so every S3 read from a workflow counts toward AWS internet egress (only 100 GB/month free). Avoid redundant full-market re-downloads across scheduled slots.
- `.github/workflows/*.yml` is allowlisted in `deploy/actions/package.py` (`WORKFLOWS`) and verified by `tests/python/test_actions_packaging.py`. Do not add unallowlisted workflow files without updating the packaging contract intentionally.
- Run offline unit tests before opening or merging a PR:
  - `PYTHONPATH=deploy/auth python -m unittest discover -s tests/python -p "test_daily_infrastructure.py"`
  - `python -m unittest discover -s tests/python -p "test_actions_packaging.py"`
  - Plus the test suite for any subsystem you changed (`test_chip*.py`, `test_concentration*.py`, `test_golden*.py`, etc.).
