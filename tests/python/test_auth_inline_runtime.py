"""Execute the CloudFormation ZipFile in a fresh interpreter, without project imports."""
import base64
from datetime import date
import gzip
import importlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import Mock, patch


class InlineRuntime(unittest.TestCase):
    def test_generated_and_checked_in_lambda_with_legacy_and_sharded_storage(self):
        from deploy.auth.chip_bundle import ROOT, MODULES, inline_handler
        from backend.detail_bundles import bundle_name
        from test_chip_history_v1 import fixture, DATASET, CODE
        from test_chip_sharded_storage import HashBoundAppends, SECOND

        template = (ROOT / 'deploy/auth/template.json').read_bytes()
        self.assertLessEqual(len(template), 51_200)
        props = json.loads(template)['Resources']['Function']['Properties']
        self.assertEqual(props['Handler'], 'index.handler')
        self.assertEqual(props['MemorySize'], 1536)
        _, frame, raw = fixture()
        frame['history'] = frame['history'][-10:]
        legacy_day = frame['history'][0]['date']
        legacy = f'data/chips/daily/{DATASET}/{CODE}'
        # An absent first candidate must not prevent a verified legacy raw read.
        frame['source']['same_session_cached_raw_key'] = f'collector/chips/raw/{"e"*16}/{CODE}.json'
        full = f'collector/chips/raw/{DATASET}/{CODE}.json'
        helper = HashBoundAppends()
        store, _, _ = helper.seed()
        appended = helper.append(store, '2026-10-19', SECOND)
        delta = f"data/chips/daily/{SECOND}/{appended['security_id']}"
        objects = {k: v for k, v in store.data.items() if k.startswith(('data/', 'collector/chips/raw/'))}
        objects[legacy+'.json'] = frame
        objects[full] = {'receipt': {'sha256': frame['source']['sha256']},
                         'raw_base64': base64.b64encode(raw).decode()}
        _, rollover, _ = fixture(end=date(2027, 1, 5))
        rollover['dataset_id'] = SECOND
        rollover_key = f'data/chips/daily/{SECOND}/{CODE}'
        objects[rollover_key+'.json'] = rollover
        details = {}
        for service, code in [('trend-volume', '000001'), ('golden-projection', '000001'),
                              ('golden-projection', 'sh000001'), ('golden-projection', 'sz399006')]:
            for dataset in (DATASET, SECOND):
                prefix = f'data/{service}/daily/{dataset}/'
                detail = dict(dataset_id=dataset, code=code, schema=f'stock.{service}.daily.stock.v1')
                details[prefix+code+'.json'] = detail
                if dataset == DATASET:
                    objects[prefix+code+'.json'] = detail
                else:
                    objects[prefix+bundle_name(code)] = dict(dataset_id=dataset, details={code: detail})
        payload = dict(objects=objects, details=details, modules=MODULES, root=str(ROOT), rollover=rollover_key,
                       histories={legacy: [legacy_day, full],
                                  delta: [appended['history'][3]['date'], appended['source']['same_session_cached_raw_key']]})
        # Different zlib builds can produce byte-distinct but equivalent archives.
        for code in set((inline_handler(), props['Code']['ZipFile'])):
            with tempfile.TemporaryDirectory() as cwd:
                result = subprocess.run([sys.executable, '-I', '-B', str(Path(__file__).resolve()), '--isolated'],
                                        cwd=cwd, input=json.dumps(dict(payload, code=code)), text=True,
                                        capture_output=True, timeout=45)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout.strip(), 'isolated runtime OK')


def isolated():
    import boto3
    from botocore.exceptions import ClientError

    data = json.load(sys.stdin)
    assert sys.flags.isolated and not sys.flags.optimize
    assert not any(Path(p).resolve().is_relative_to(data['root']) for p in sys.path)
    assert importlib.util.find_spec('backend') is None
    assert importlib.util.find_spec('_stock_auth_handler') is None
    os.environ.update(USER_POOL_ID='fixture', USER_POOL_CLIENT_ID='test', AWS_REGION='us-east-1',
                      DATA_BUCKET='offline', ALLOWED_ORIGIN='https://example.invalid')
    storage, cognito = Mock(), Mock()
    cognito.get_user.return_value = {'Username': 'fixture'}
    errors, reads = {}, []
    def get(*, Bucket, Key):
        assert Bucket == 'offline'
        reads.append(Key)
        if Key in errors or Key not in data['objects']:
            raise ClientError({'Error': {'Code': errors.get(Key, 'AccessDenied')}}, 'GetObject')
        raw = gzip.compress(json.dumps(data['objects'][Key]).encode())
        return {'Body': io.BytesIO(raw), 'ContentLength': len(raw)}
    storage.get_object.side_effect = get
    namespace = {'__name__': 'index'}
    library = Path(re.search(r"_chip_library='(/tmp/stock-chip-library-[0-9a-f]{64}\.zip)'", data['code'])[1])
    existed = library.exists()
    try:
        with patch.object(boto3, 'client', side_effect={'cognito-idp': cognito, 's3': storage}.__getitem__):
            exec(compile(data['code'], 'index.py', 'exec'), namespace)
        for name in data['modules']:
            module = importlib.import_module(name[:-3].replace('/', '.').removesuffix('.__init__'))
            assert module.__file__.startswith(str(library) + '/'), module.__file__
        api = sys.modules['_stock_auth_handler']
        assert api.__file__.startswith(str(library) + '/')
        claims = dict(iss=api.ISSUER, client_id=api.CLIENT, token_use='access', auth_time=time.time(), exp=time.time()+900)
        cookie = api.ACCESS+'=fixture.'+base64.urlsafe_b64encode(json.dumps(claims).encode()).decode()+'.fixture'
        def request(key, status=200, *, auth=True, batch=False):
            event = {'rawPath': '/'+key, 'requestContext': {'http': {'method': 'GET'}},
                     'cookies': [cookie] if auth else [], 'queryStringParameters': {'batch': '8'} if batch else {}}
            response = namespace['handler'](event, None)
            assert response['statusCode'] == status, (key, response['statusCode'], response['body'][:200])
            return json.loads(response['body'])
        rollover = request(data['rollover']+'/history/2027-01-04.json')
        assert rollover['previous_date'] == '2026-12-31'
        assert set(rollover['snapshots']) == {'2026-12-31', '2027-01-04'}
        assert rollover['calendar_source'].endswith('c_20261223_10841920.shtml')
        for key, detail in data['details'].items():
            assert request(key) == detail
            request(key, 401, auth=False)
        for prefix, (date, raw_key) in data['histories'].items():
            assert request(prefix+'.json') == data['objects'][prefix+'.json']
            path = prefix+'/history/'+date+'.json'
            history = request(path)
            assert history['input_kind'] == 'HASH_BOUND_ARCHIVE' and history['input_archive_key'] == raw_key
            assert history['snapshots'][date]['security_id'] == prefix.split('/')[-1]
            assert request(path, batch=True)['frames'][date] == history
            before = len(reads)
            assert request(path) == history
            # Only successful immutable reads are cached. An optional 403 stays retryable.
            assert all(key not in data['objects'] for key in reads[before:])
            before = len(reads)
            request(path, 401, auth=False)
            assert len(reads) == before
        for cache, limit in [(api._detail_store, 64), (api._history_store, 16)]:
            assert 0 < cache.size <= cache.max_bytes == limit * 1024 * 1024
            assert len(cache.values) <= cache.max_entries
        for service in ('trend-volume', 'golden-projection', 'chips'):
            key = f'data/{service}/daily/aaaaaaaaaaaaaaaa/000003.json'
            request(key, 503)
            errors[key] = 'NoSuchKey'
            request(key, 404)
            errors[key] = '404'
            request(key, 404)
        request('collector/chips/raw/aaaaaaaaaaaaaaaa/000003.json', 404)
        print('isolated runtime OK')
    finally:
        if not existed:
            library.unlink(missing_ok=True)


if __name__ == '__main__':
    if sys.argv[1:] == ['--isolated']:
        isolated()
    else:
        unittest.main()
