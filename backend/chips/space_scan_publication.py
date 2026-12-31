"""Build and atomically publish full-market big-grid space scan from committed chips frames."""
from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
import gzip
import hashlib
import io
import json
from pathlib import Path
import re
import subprocess
import tempfile

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError

from .handoff import local_frames

CHIPS_PREFIX = 'data/chips/daily/'
MANIFEST_KEY = CHIPS_PREFIX + 'manifest.json'
PUBLICATION_KEY = CHIPS_PREFIX + 'space-scan-publication.json'
PUBLICATION_SCHEMA = 'stock.video-space.scan.publication.v1'
RULE_VERSION = 'space-scan.big-grid-parent.v1'
ROOT = Path(__file__).resolve().parents[2]
BUILDER = ROOT / 'tooling/build-space-scan-daily.mjs'


def _read_s3_json(client, bucket: str, key: str, max_bytes: int = 32 * 1024 * 1024):
    try:
        resp = client.get_object(Bucket=bucket, Key=key)
    except ClientError as exc:
        if exc.response['Error']['Code'] in ('NoSuchKey', '404'):
            return None, None
        raise
    body = resp['Body']
    try:
        raw = body.read(max_bytes + 1)
    finally:
        body.close()
    if len(raw) > max_bytes:
        raise ValueError(f'S3 object exceeds bound: {key}')
    if raw[:2] == b'\x1f\x8b':
        with gzip.GzipFile(fileobj=io.BytesIO(raw)) as stream:
            raw = stream.read(max_bytes * 2 + 1)
    return json.loads(raw), resp.get('ETag')


def _download_frame_to_file(client, bucket: str, key: str, dest: Path) -> bool:
    try:
        resp = client.get_object(Bucket=bucket, Key=key)
    except ClientError as exc:
        if exc.response['Error']['Code'] in ('NoSuchKey', '404'):
            return False
        raise
    body = resp['Body']
    try:
        raw = body.read(8 * 1024 * 1024 + 1)
    finally:
        body.close()
    dest.write_bytes(raw)
    return True


def _write_gzip_json(client, bucket: str, key: str, raw_bytes: bytes, *, etag: str | None = None, create_only: bool = False):
    gz = gzip.compress(raw_bytes, mtime=0)
    args = {
        'Bucket': bucket,
        'Key': key,
        'Body': gz,
        'ContentType': 'application/json; charset=utf-8',
        'ContentEncoding': 'gzip',
        'CacheControl': 'no-store, private',
        'ServerSideEncryption': 'AES256',
    }
    if etag is not None:
        args['IfMatch'] = etag
    elif create_only:
        args['IfNoneMatch'] = '*'
    client.put_object(**args)
    return len(gz)


def publish_space_scan(
    *,
    bucket: str,
    region: str = 'us-east-1',
    profile: str | None = None,
    local_chips_dir: str | None = None,
    workers: int = 16,
    publish: bool = False,
    force: bool = False,
    out_path: str | None = None,
):
    session = boto3.Session(profile_name=profile, region_name=region)
    client = session.client(
        's3',
        config=Config(
            connect_timeout=8,
            read_timeout=25,
            retries={'max_attempts': 3, 'mode': 'standard'},
            max_pool_connections=max(24, workers + 8),
        ),
    )

    manifest, _ = _read_s3_json(client, bucket, MANIFEST_KEY)
    if not isinstance(manifest, dict):
        raise RuntimeError('CHIPS_MANIFEST_MISSING')
    dataset_id = manifest.get('dataset_id')
    as_of = manifest.get('as_of')
    if not isinstance(dataset_id, str) or not re.fullmatch(r'[a-f0-9]{16}', dataset_id):
        raise ValueError(f'INVALID_DATASET_ID: {dataset_id}')
    if not isinstance(as_of, str) or not re.fullmatch(r'\d{4}-\d{2}-\d{2}', as_of):
        raise ValueError(f'INVALID_AS_OF: {as_of}')

    current_pub, pub_etag = _read_s3_json(client, bucket, PUBLICATION_KEY)
    if (
        publish
        and not force
        and isinstance(current_pub, dict)
        and current_pub.get('schema') == PUBLICATION_SCHEMA
        and current_pub.get('dataset_id') == dataset_id
        and current_pub.get('as_of') == as_of
        and current_pub.get('rule_version') == RULE_VERSION
    ):
        return {
            'status': 'ALREADY_PUBLISHED',
            'dataset_id': dataset_id,
            'as_of': as_of,
            'rule_version': RULE_VERSION,
            'counts': current_pub.get('counts'),
        }

    screening_key = f'{CHIPS_PREFIX}{dataset_id}/screening.json'
    screening, _ = _read_s3_json(client, bucket, screening_key, max_bytes=32 * 1024 * 1024)
    if not isinstance(screening, dict) or not isinstance(screening.get('rows'), list):
        raise RuntimeError('CHIPS_SCREENING_MISSING')

    codes = [
        str(r['security_id'])
        for r in screening['rows']
        if isinstance(r, dict) and isinstance(r.get('security_id'), str) and re.fullmatch(r'\d{6}', r['security_id'])
    ]

    with tempfile.TemporaryDirectory(prefix='space-scan-') as tmp:
        tmp_dir = Path(tmp)
        manifest_file = tmp_dir / 'manifest.json'
        screening_file = tmp_dir / 'screening.json'
        manifest_file.write_text(json.dumps(manifest, ensure_ascii=False), encoding='utf-8')
        screening_file.write_text(json.dumps(screening, ensure_ascii=False), encoding='utf-8')

        frames_dir: Path | None = None
        if local_chips_dir:
            lookup = local_frames(local_chips_dir, manifest)
            candidate_dir = Path(local_chips_dir) / dataset_id
            if codes and lookup(codes[0]) is not None and candidate_dir.is_dir():
                frames_dir = candidate_dir

        downloaded = 0
        if frames_dir is None:
            frames_dir = tmp_dir / 'frames'
            frames_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
            with ThreadPoolExecutor(max_workers=workers) as pool:
                futures = {
                    pool.submit(
                        _download_frame_to_file,
                        client,
                        bucket,
                        f'{CHIPS_PREFIX}{dataset_id}/{code}.json',
                        frames_dir / f'{code}.json',
                    ): code
                    for code in codes
                }
                for fut in as_completed(futures):
                    if fut.result():
                        downloaded += 1

        scan_file = Path(out_path) if out_path else (tmp_dir / 'space-scan-v1.json')
        scan_file.parent.mkdir(parents=True, exist_ok=True)
        proc = subprocess.run(
            [
                'node',
                '--experimental-strip-types',
                str(BUILDER),
                '--frames-dir',
                str(frames_dir),
                '--manifest',
                str(manifest_file),
                '--screening',
                str(screening_file),
                '--out',
                str(scan_file),
            ],
            cwd=str(ROOT),
            check=True,
            capture_output=True,
            text=True,
        )
        summary = json.loads(proc.stdout.strip().splitlines()[-1])
        payload_bytes = scan_file.read_bytes()
        payload_sha = hashlib.sha256(payload_bytes).hexdigest()
        if payload_sha != summary['payload_sha256']:
            raise RuntimeError('PAYLOAD_SHA_MISMATCH')

        payload_key = f'{CHIPS_PREFIX}{dataset_id}/space-scan-v1.json'
        publication = {
            'schema': PUBLICATION_SCHEMA,
            'rule_version': summary['rule_version'],
            'dataset_id': dataset_id,
            'as_of': as_of,
            'generated_at': datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z'),
            'payload_key': payload_key,
            'payload_sha256': payload_sha,
            'counts': summary['counts'],
        }

        gz_bytes = None
        if publish:
            gz_bytes = _write_gzip_json(client, bucket, payload_key, payload_bytes)
            pub_bytes = json.dumps(publication, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
            _write_gzip_json(
                client,
                bucket,
                PUBLICATION_KEY,
                pub_bytes,
                etag=pub_etag,
                create_only=(pub_etag is None),
            )

        return {
            'status': 'PUBLISHED' if publish else 'DRY_RUN',
            'dataset_id': dataset_id,
            'as_of': as_of,
            'rule_version': summary['rule_version'],
            'downloaded_frames': downloaded,
            'used_local_handoff': downloaded == 0,
            'payload_key': payload_key,
            'payload_sha256': payload_sha,
            'raw_bytes': len(payload_bytes),
            'gzip_bytes': gz_bytes,
            'duration_ms': summary['duration_ms'],
            'counts': summary['counts'],
        }


def main():
    parser = argparse.ArgumentParser(description='Publish full-market big-grid space scan.')
    parser.add_argument('--bucket', required=True)
    parser.add_argument('--region', default='us-east-1')
    parser.add_argument('--profile', default=None)
    parser.add_argument('--local-chips-dir', default=None)
    parser.add_argument('--workers', type=int, default=16)
    parser.add_argument('--out', default=None)
    parser.add_argument('--publish', action='store_true')
    parser.add_argument('--force', action='store_true')
    args = parser.parse_args()
    result = publish_space_scan(
        bucket=args.bucket,
        region=args.region,
        profile=args.profile,
        local_chips_dir=args.local_chips_dir,
        workers=args.workers,
        publish=args.publish,
        force=args.force,
        out_path=args.out,
    )
    print(json.dumps(result, ensure_ascii=False))


if __name__ == '__main__':
    main()
