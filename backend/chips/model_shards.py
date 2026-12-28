"""One mutable shard at a time in the lease-owning parent, never in pool workers."""
from __future__ import annotations

import hashlib
from itertools import groupby
import re


def shard_id(code):
    return int(hashlib.sha256(code.encode('ascii')).hexdigest(), 16) % 64


def shard_key(code):
    return f'collector/chips/model-shards/shard-{shard_id(code):02d}.json'


def grouped(items, code):
    # Stable sort retains the exchange interleaving inside each shard.
    def number(item):
        return shard_id(code(item))
    return groupby(sorted(items, key=number), key=number)


class ModelShard:
    def __init__(self, store, number):
        self.store = store
        self.number = number
        self.key = f'collector/chips/model-shards/shard-{number:02d}.json'
        value, self.etag = store.get(self.key)
        self.dirty = False
        if value is None:
            self.models = {}
            return
        if (not self.etag or not isinstance(value, dict) or type(value.get('shard')) is not int
                or value.get('schema') != 'stock.chips.model-shard.v1'
                or value.get('shard') != number or not isinstance(value.get('models'), dict)):
            raise ValueError('MODEL_SHARD_IDENTITY_CONFLICT')
        self.models = value['models']
        for code, model in self.models.items():
            if (not re.fullmatch('[0-9]{6}', code) or shard_id(code) != number
                    or not isinstance(model, dict) or model.get('security_id') != code):
                raise ValueError('MODEL_SHARD_MEMBER_CONFLICT')

    def get(self, code):
        if code not in self.models:
            return self.store.get(f'collector/chips/model/{code}.json')[0]
        return self.models[code]

    def update(self, code, model):
        if model is None:
            return
        if model.get('security_id') != code or shard_id(code) != self.number:
            raise ValueError('MODEL_SHARD_MEMBER_CONFLICT')
        self.models[code] = model
        self.dirty = True

    def flush(self, owned):
        if self.dirty:
            document = {'schema': 'stock.chips.model-shard.v1', 'shard': self.number,
                        'models': dict(sorted(self.models.items()))}
            owned()
            self.etag = self.store.put(self.key, document, match=self.etag,
                                       new=self.etag is None, compressed=True)
            self.dirty = False
