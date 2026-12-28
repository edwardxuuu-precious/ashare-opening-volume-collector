"""Private, optional same-job cache. Only the S3 manifest vouches for the index."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import re
import tempfile


def _directory(root, dataset):
    if not isinstance(dataset, str) or not re.fullmatch('[0-9a-f]{16}', dataset):
        raise ValueError('LOCAL_CHIP_DATASET_INVALID')
    directory = Path(root) / dataset
    if directory.is_symlink():
        raise ValueError('LOCAL_CHIP_DIRECTORY_INVALID')
    return directory


def _save(root, dataset, name, value):
    raw = json.dumps(value, ensure_ascii=False, separators=(',', ':')).encode()
    digest = hashlib.sha256(raw).hexdigest()
    if root is not None:
        try:
            directory = _directory(root, dataset)
            directory.mkdir(mode=0o700, parents=True, exist_ok=True)
            with tempfile.NamedTemporaryFile(dir=directory, delete=False) as stream:
                stream.write(raw)
            Path(stream.name).replace(directory / name)
        except (OSError, ValueError):
            # A full/missing runner disk must never prevent S3 publication.
            pass
    return digest


def save_frame(root, frame):
    code = frame['security_id']
    if not re.fullmatch('[0-9]{6}', code):
        raise ValueError('LOCAL_CHIP_CODE_INVALID')
    return _save(root, frame['dataset_id'], code + '.json', frame)


def seal_frames(root, dataset, hashes):
    return _save(root, dataset, 'index.json', dict(sorted(hashes.items())))


def _read(path, expected, limit):
    if not expected or path.is_symlink() or not path.is_file():
        return None
    with path.open('rb') as stream:
        raw = stream.read(limit + 1)
    if len(raw) <= limit and hashlib.sha256(raw).hexdigest() == expected:
        return json.loads(raw)
    return None


def local_frames(root, source_manifest):
    """Return the same decoded frame and SHA-256 as Storage.get, or a miss."""
    dataset = source_manifest.get('dataset_id')
    try:
        directory = _directory(root, dataset)
        hashes = _read(directory / 'index.json', source_manifest.get('frame_index_sha256'), 2 << 20)
        if (dataset != source_manifest.get('active_slot') or not isinstance(hashes, dict)
                or len(hashes) != source_manifest.get('universe_total')):
            return lambda code: None
    except (OSError, ValueError, TypeError):
        return lambda code: None

    def lookup(code):
        if not re.fullmatch('[0-9]{6}', code):
            return None
        try:
            digest = hashes.get(code)
            frame = _read(directory / (code + '.json'), digest, 8 << 20)
            if (isinstance(frame, dict) and frame.get('schema') == 'stock.chips.market.stock.v1'
                    and frame.get('dataset_id') == dataset and frame.get('security_id') == code
                    and frame.get('as_of') == source_manifest.get('as_of')):
                return frame, digest
        except (OSError, ValueError, TypeError):
            pass
        return None

    return lookup
