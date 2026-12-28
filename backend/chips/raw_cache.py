"""Lossless previous-session quote appends. No chain of incremental reads."""
from __future__ import annotations

import base64
import hashlib
import json

from .history import archive_bytes, archive_keys


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':')).encode()


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def bind_cache(model, raw, receipt, base=None):
    """Remember all provider-specific fields, storing klines only once."""
    value = json.loads(raw)
    if encode(value) != raw:
        return  # Legacy/noncanonical encoding: require the original object next time.
    value['data']['klines'] = None
    model['_source_template'] = value
    model['_archive_receipt'] = receipt
    if base:
        model['_archive_base_key'], model['_base_sha256'], model['_base_rows'] = base
    # Bind the receipt and the anchor to the raw digest, not just the OHLC rows.
    model['_binding_sha256'] = binding(model)


def binding(model):
    return sha(encode([model.get(name) for name in (
        '_source_bundle_sha256', '_source_raw_key', '_archive_receipt',
        '_archive_base_key', '_base_sha256', '_base_rows')]))


def restore_cache(model, code):
    """A miss (including a damaged template) always falls back to the real archive."""
    if model.get('security_id') != code or not model.get('_source_template'):
        return None
    try:
        receipt = model['_archive_receipt']
        if (model.get('_binding_sha256') != binding(model)
                or receipt['sha256'] != model['_source_bundle_sha256']
                or receipt.get('provider', 'EASTMONEY') != model['_source_provider']):
            return None
        template = model['_source_template']
        if template['data']['code'] != code:
            return None
        raw = encode({**template, 'data': {**template['data'], 'klines': model['_source_history']}})
        if sha(raw) != receipt['sha256']:
            return None
        return raw, dict(receipt), model_base(model)
    except (KeyError, TypeError, ValueError, AttributeError):
        return None


def model_base(model):
    if model.get('_archive_base_key'):
        return model['_archive_base_key'], model['_base_sha256'], model['_base_rows']
    return model['_source_raw_key'], model['_source_bundle_sha256'], len(model['_source_history'])


def read_cached(store, key, code, model, previous_session):
    if key not in archive_keys({'security_id': code, 'source': {'same_session_cached_raw_key': key}}):
        raise ValueError('CACHE_SOURCE_KEY_INVALID')
    if previous_session:
        restored = restore_cache(model, code)
        if restored:
            return restored
    saved, _ = store.get(key)
    if not saved:
        return None
    receipt = saved['receipt']
    if receipt['sha256'] != model.get('_source_bundle_sha256'):
        raise ValueError('SAME_SESSION_CACHE_SOURCE_HASH_MISMATCH')
    raw = archive_bytes(saved, code, receipt['sha256'], lambda k: store.get(k)[0])
    count = len(json.loads(raw)['data']['klines'])
    base = (key, receipt['sha256'], count)
    if 'append_v1' in saved:
        delta = saved['append_v1']
        base = (receipt['archive_base_raw_key'], delta['base_sha256'], count - len(delta['lines']))
    return raw, dict(receipt), base


def appended_archive(original, raw, receipt, base):
    """Only one positive appended bar may differ besides the two overlay fields.

    Rebase at 64 appends. The original base always remains independently
    addressable and pinned by the frame, model and published lineage.
    """
    before, after = json.loads(original), json.loads(raw)
    lines = after['data']['klines']
    key, digest, count = base
    if (len(lines) - count in range(1, 65) and 'current_session_quote_overlay' in after
            and before['data']['klines'] == lines[:-1] and len(raw) <= 3*1024*1024*3//4):
        before['data']['klines'] = lines
        before['confirmed_no_trade_sessions'] = after['confirmed_no_trade_sessions']
        before['current_session_quote_overlay'] = after['current_session_quote_overlay']
        if encode(before) == raw:
            receipt['archive_base_raw_key'] = key
            return {'receipt': receipt, 'append_v1': {'base_sha256': digest, 'lines': lines[count:],
                    'no_trade': after['confirmed_no_trade_sessions'], 'overlay': after['current_session_quote_overlay']}}, base
    receipt.pop('archive_base_raw_key', None)
    return {'receipt': receipt, 'raw_base64': base64.b64encode(raw).decode()}, None
