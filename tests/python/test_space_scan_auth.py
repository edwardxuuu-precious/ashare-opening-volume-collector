"""Auth gateway tests for big-grid space-scan read paths (offline, no AWS)."""
import importlib.util
from io import BytesIO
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
        self.calls = []
        self.missing = False

    def get_object(self, **kwargs):
        self.calls.append(kwargs)
        if self.missing:
            raise FakeClientError('NoSuchKey')
        return {'Body': BytesIO(b'{"schema":"stock.video-space.scan.v1"}')}


class SpaceScanAuthCases(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.s3 = FakeS3()
        boto = types.ModuleType('boto3')
        boto.client = lambda service: cls.s3 if service == 's3' else object()
        exceptions = types.ModuleType('botocore.exceptions')
        exceptions.ClientError = FakeClientError
        exceptions.BotoCoreError = type('FakeBotoCoreError', (Exception,), {})
        path = Path(__file__).resolve().parents[2] / 'deploy/auth/handler.py'
        spec = importlib.util.spec_from_file_location('space_scan_auth_candidate', path)
        cls.module = importlib.util.module_from_spec(spec)
        with patch.dict(sys.modules, {'boto3': boto, 'botocore': types.ModuleType('botocore'), 'botocore.exceptions': exceptions}), patch.dict(os.environ, {
            'USER_POOL_ID': 'POOL', 'USER_POOL_CLIENT_ID': 'CLIENT', 'DATA_BUCKET': 'BUCKET',
            'ALLOWED_ORIGIN': 'https://example.invalid', 'AWS_REGION': 'us-east-1'}):
            spec.loader.exec_module(cls.module)

    def setUp(self):
        self.s3.calls.clear()
        self.s3.missing = False
        self.module.current_user = lambda token: 'tester'

    def request(self, path, method='GET'):
        return self.module.handler(
            {'rawPath': path, 'requestContext': {'http': {'method': method}}, 'headers': {'origin': 'https://example.invalid'}},
            None,
        )

    def test_anonymous_space_scan_requests_require_login(self):
        self.module.current_user = lambda token: None
        for path in (
            '/data/chips/daily/space-scan-publication.json',
            '/data/chips/daily/0123456789abcdef/space-scan-v1.json',
        ):
            self.assertEqual(self.request(path)['statusCode'], 401)
        self.assertEqual(self.s3.calls, [])

    def test_authenticated_space_scan_reads_succeed_and_writes_blocked(self):
        for path, key in (
            ('/data/chips/daily/space-scan-publication.json', 'data/chips/daily/space-scan-publication.json'),
            ('/data/chips/daily/0123456789abcdef/space-scan-v1.json', 'data/chips/daily/0123456789abcdef/space-scan-v1.json'),
        ):
            r = self.request(path)
            self.assertEqual(r['statusCode'], 200)
            self.assertEqual(self.s3.calls[-1], {'Bucket': 'BUCKET', 'Key': key})
            self.assertEqual(self.request(path, 'POST')['statusCode'], 404)


if __name__ == '__main__':
    unittest.main()
