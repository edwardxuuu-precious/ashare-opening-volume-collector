"""Auth & persistence tests for manual-board cloud storage (offline, no AWS)."""
import importlib.util
from io import BytesIO
import json
import os
from pathlib import Path
import sys
import types
import unittest
from unittest.mock import patch


class FakeClientError(Exception):
    def __init__(self, code):
        self.response = {'Error': {'Code': code}}


class FakeS3:
    def __init__(self):
        self.store = {}
        self.etags = {}

    def get_object(self, Bucket, Key):
        if Key not in self.store:
            raise FakeClientError('NoSuchKey')
        return {'Body': BytesIO(self.store[Key]), 'ETag': self.etags[Key]}

    def put_object(self, Bucket, Key, Body, **kwargs):
        if kwargs.get('IfNoneMatch') == '*' and Key in self.store:
            raise FakeClientError('PreconditionFailed')
        if 'IfMatch' in kwargs and self.etags.get(Key) != kwargs['IfMatch']:
            raise FakeClientError('PreconditionFailed')
        self.store[Key] = Body
        self.etags[Key] = f'etag-{len(self.store)}-{len(Body)}'
        return {'ETag': self.etags[Key]}


class ManualBoardAuthCases(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.s3 = FakeS3()
        boto = types.ModuleType('boto3')
        boto.client = lambda service: cls.s3 if service == 's3' else object()
        exceptions = types.ModuleType('botocore.exceptions')
        exceptions.ClientError = FakeClientError
        exceptions.BotoCoreError = type('FakeBotoCoreError', (Exception,), {})
        path = Path(__file__).resolve().parents[2] / 'deploy/auth/handler.py'
        spec = importlib.util.spec_from_file_location('manual_board_auth_candidate', path)
        cls.module = importlib.util.module_from_spec(spec)
        with patch.dict(sys.modules, {'boto3': boto, 'botocore': types.ModuleType('botocore'), 'botocore.exceptions': exceptions}), patch.dict(os.environ, {
            'USER_POOL_ID': 'POOL', 'USER_POOL_CLIENT_ID': 'CLIENT', 'DATA_BUCKET': 'BUCKET',
            'ALLOWED_ORIGIN': 'https://example.invalid', 'AWS_REGION': 'us-east-1'}):
            spec.loader.exec_module(cls.module)

    def setUp(self):
        self.s3.store.clear()
        self.s3.etags.clear()
        self.module.current_user = lambda token: 'boss'

    def request(self, method='GET', body=None, origin='https://example.invalid'):
        ev = {
            'rawPath': '/data/manual-board/board.json',
            'requestContext': {'http': {'method': method}},
            'headers': {'origin': origin},
        }
        if body is not None:
            ev['body'] = json.dumps(body, ensure_ascii=False)
        return self.module.handler(ev, None)

    def test_anonymous_cannot_read_or_write_manual_board(self):
        self.module.current_user = lambda token: None
        self.assertEqual(self.request('GET')['statusCode'], 401)
        self.assertEqual(self.request('POST', {'schema': 'stock.manual-board.v1', 'revision': 0, 'items': []})['statusCode'], 401)

    def test_missing_object_concealed_as_access_denied_returns_empty_board(self):
        orig_get = self.s3.get_object
        def deny_missing(Bucket, Key):
            if Key not in self.s3.store:
                raise FakeClientError('AccessDenied')
            return orig_get(Bucket, Key)
        self.s3.get_object = deny_missing
        try:
            r = self.request('GET')
            self.assertEqual(r['statusCode'], 200)
            self.assertEqual(json.loads(r['body'])['items'], [])
        finally:
            self.s3.get_object = orig_get

    def test_empty_get_then_post_save_and_cas_conflict(self):
        r0 = self.request('GET')
        self.assertEqual(r0['statusCode'], 200)
        d0 = json.loads(r0['body'])
        self.assertEqual(d0['revision'], 0)
        self.assertEqual(d0['items'], [])

        payload = {
            'schema': 'stock.manual-board.v1',
            'revision': 0,
            'items': [{
                'code': '002199',
                'name': '东晶电子',
                'note': '大格底观察',
                'lines': [
                    {'id': 'l1', 'price': 11.01, 'style': 'major', 'label': '上沿'},
                    {'id': 'l2', 'price': 9.7883, 'style': 'mid', 'label': '50%'},
                    {'id': 'l3', 'price': 8.7021, 'style': 'accent', 'label': '下沿'},
                ],
            }],
        }
        r1 = self.request('POST', payload)
        self.assertEqual(r1['statusCode'], 200)
        d1 = json.loads(r1['body'])
        self.assertEqual(d1['revision'], 1)
        self.assertEqual(d1['items'][0]['updated_by'], 'boss')

        # Stale revision triggers 409 conflict
        r_stale = self.request('POST', payload)
        self.assertEqual(r_stale['statusCode'], 409)

        # Cross-origin POST is rejected with 403
        r_origin = self.request('POST', {**payload, 'revision': 1}, origin='https://evil.invalid')
        self.assertEqual(r_origin['statusCode'], 403)

        # Invalid price rejected with 400
        bad = {**payload, 'revision': 1, 'items': [{**payload['items'][0], 'lines': [{'id': 'x', 'price': -1, 'style': 'major'}]}]}
        self.assertEqual(self.request('POST', bad)['statusCode'], 400)


if __name__ == '__main__':
    unittest.main()
