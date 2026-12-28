"""Daily detail shards shared by trend volume and golden projection."""
from collections import defaultdict
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
import hashlib
import time

# Mirrored by the authenticated reader. The filename is part of the storage contract.
BUNDLE_COUNT = 32
MAX_BUNDLE_BYTES = 8 * 1024 * 1024
MAX_BUNDLE_DECODED = 16 * 1024 * 1024


def bundle_name(code):
    shard = int(hashlib.sha256(code.encode('ascii')).hexdigest(), 16) % BUNDLE_COUNT
    return f'bundle-{shard:02d}.json'


def publish_bundles(store, prefix, dataset, stocks, calculate, *, workers, deadline,
                    progress, read_failure, previous=None):
    """Retain at most one generation pair of shards plus the screen and audit rows."""
    groups = defaultdict(list)
    for stock in stocks:
        groups[bundle_name(stock['code'])].append(stock)

    rows, audits = [], []
    saved_count, saved_at = 0, time.monotonic()
    with ThreadPoolExecutor(max_workers=workers) as pool:
        for name, members in sorted(groups.items()):
            if time.monotonic() >= deadline:
                break
            prior = previous(name) if previous else None
            details = {}
            pending = iter(members)
            active = {}
            while True:
                while len(active) < workers and time.monotonic() < deadline:
                    stock = next(pending, None)
                    if stock is None:
                        break
                    active[pool.submit(calculate, stock, prior)] = stock['code']
                if not active:
                    break
                finished, _ = wait(active, timeout=10, return_when=FIRST_COMPLETED)
                for future in finished:
                    code = active.pop(future)
                    detail, audit = future.result()
                    if code in details or detail.get('code') != code or detail.get('dataset_id') != dataset:
                        raise ValueError('BUNDLE_DETAIL_IDENTITY')
                    details[code] = detail
                    rows.append(detail['row'])
                    audits.append(audit)
                if len(rows) >= 20 and all(read_failure in row['reasons'] for row in rows):
                    raise RuntimeError('SOURCE_STORAGE_UNAVAILABLE_STOPPED')
                if len(rows) - saved_count >= 100 or time.monotonic() - saved_at >= 30:
                    progress(len(rows))
                    saved_count, saved_at = len(rows), time.monotonic()
            if len(details) != len(members):
                break  # A partial shard must never occupy an immutable key on retry.
            store.put_immutable(prefix + dataset + '/' + name,
                                {'dataset_id': dataset, 'details': dict(sorted(details.items()))})
    return rows, audits
