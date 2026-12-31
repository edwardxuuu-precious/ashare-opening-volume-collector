"""Cognito sessions and private stock data. Never log requests or credentials."""
import base64
import gzip
import hashlib
import io
import json
import math
import os
import re
import time
import zlib
from http.cookies import SimpleCookie
from typing import NamedTuple, Optional

import boto3
from botocore.exceptions import BotoCoreError, ClientError

POOL = os.environ['USER_POOL_ID']
CLIENT = os.environ['USER_POOL_CLIENT_ID']
BUCKET = os.environ['DATA_BUCKET']
ORIGIN = os.environ['ALLOWED_ORIGIN']
ISSUER = f'https://cognito-idp.{os.environ["AWS_REGION"]}.amazonaws.com/{POOL}'
ACCESS = '__Host-stock-access'
REFRESH = '__Host-stock-refresh'
SESSION_SECONDS = 15 * 86400
cognito = boto3.client('cognito-idp')
s3 = boto3.client('s3')
_history_store = None
_detail_store = None


def response(status, data, cookies=None):
    result = {'statusCode': status, 'headers': {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store, private',
        'x-content-type-options': 'nosniff',
        'access-control-allow-origin': ORIGIN,
        'access-control-allow-credentials': 'true',
        'vary': 'Origin',
    }, 'body': json.dumps(data, ensure_ascii=False)}
    if cookies:
        result['cookies'] = cookies
    return result


def accepts_gzip(header):
    """An explicit gzip q=0 overrides a wildcard; malformed qualities never opt in."""
    qualities = {}
    for part in header.lower().split(','):
        values = [value.strip() for value in part.split(';')]
        coding = values[0]
        if coding not in ('gzip', '*'):
            continue
        quality = 1.0
        for value in values[1:]:
            if value.startswith('q='):
                try:
                    quality = float(value[2:])
                except ValueError:
                    quality = 0.0
        qualities[coding] = quality if 0 <= quality <= 1 else 0.0
    return qualities.get('gzip', qualities.get('*', 0)) > 0


GZIP_PASSTHROUGH_MIN_BYTES = 32768


def passthrough_gzip_response(raw, accept_encoding):
    """Serve pre-gzipped verified private S3 payloads without gunzip/parse/re-gzip."""
    if len(raw) < GZIP_PASSTHROUGH_MIN_BYTES or raw[:2] != b'\x1f\x8b' or not accepts_gzip(accept_encoding):
        return None
    result = response(200, None)
    result['headers']['vary'] = 'Origin, Accept-Encoding'
    result['headers']['content-encoding'] = 'gzip'
    result['body'] = base64.b64encode(raw).decode('ascii')
    result['isBase64Encoded'] = True
    if len(json.dumps(result, ensure_ascii=True).encode('utf-8')) > 5900000:
        return response(413, {'error': '行情数据响应过大，请使用支持 gzip 压缩传输的客户端。'})
    return result


def data_response(data, accept_encoding):
    """Keep large stock-day data below Lambda's synchronous response envelope limit."""
    result = response(200, data)
    result['headers']['vary'] = 'Origin, Accept-Encoding'
    body = result['body'].encode('utf-8')
    if len(body) >= 65536 and accepts_gzip(accept_encoding):
        result['body'] = base64.b64encode(gzip.compress(body, compresslevel=6, mtime=0)).decode('ascii')
        result['headers']['content-encoding'] = 'gzip'
        result['isBase64Encoded'] = True
    # Includes JSON envelope + base64/escape expansion, with headroom below 6 MB.
    if len(json.dumps(result, ensure_ascii=True).encode('utf-8')) > 5900000:
        return response(413, {'error': '行情数据响应过大，请使用支持 gzip 压缩传输的客户端。'})
    return result


def triangle_response(raw, accept_encoding):
    if len(raw) > 16 * 1024 * 1024:
        raise ValueError('Triangle payload exceeds its decoded bound')
    json.loads(raw)
    result = response(200, None)
    result['body'] = raw.decode('utf-8')
    result['headers']['vary'] = 'Origin, Accept-Encoding'
    if len(raw) >= 65536 and accepts_gzip(accept_encoding):
        result['body'] = base64.b64encode(gzip.compress(raw, compresslevel=6, mtime=0)).decode('ascii')
        result['headers']['content-encoding'] = 'gzip'
        result['isBase64Encoded'] = True
    if len(json.dumps(result, ensure_ascii=True).encode('utf-8')) > 5900000:
        return response(413, {'error': '行情数据响应过大，请使用支持 gzip 压缩传输的客户端。'})
    return result


def daily_snapshot(path, accept_encoding, missing):
    """Only authenticated daily symbol requests can select a bundle member."""
    key = path.lstrip('/')
    directory, filename = key.rsplit('/', 1)
    try:
        if '/daily/' in directory and filename != 'screening.json':
            code = filename.removesuffix('.json')
            from backend.chips.history import ImmutableHistoryStore, read_json
            global _detail_store
            if _detail_store is None:
                _detail_store = ImmutableHistoryStore(s3, max_bytes=64 * 1024 * 1024, max_entries=64)
            dataset = directory.rsplit('/', 1)[1]
            slot = int(hashlib.sha256(code.encode()).hexdigest(), 16) % 32
            try:
                bundle = read_json(_detail_store, BUCKET, f'{directory}/bundle-{slot:02d}.json')
            except ClientError as exc:
                # Without ListBucket a legacy generation's absent bundle can
                # return 403. Try only the original allowlisted symbol key.
                if exc.response['Error']['Code'] not in ('NoSuchKey', '404', 'AccessDenied', '403'):
                    raise
            else:
                if (not isinstance(bundle, dict) or bundle.get('dataset_id') != dataset
                        or not isinstance(bundle.get('details'), dict)):
                    raise ValueError('Invalid daily bundle')
                if code not in bundle['details']:
                    return response(404, {'error': missing})
                detail = bundle['details'][code]
                service = key.split('/')[1]
                if (not isinstance(detail, dict) or detail.get('dataset_id') != dataset
                        or detail.get('code') != code or detail.get('schema') != f'stock.{service}.daily.stock.v1'):
                    raise ValueError('Invalid daily detail')
                return data_response(detail, accept_encoding)
        raw = s3.get_object(Bucket=BUCKET, Key=key)['Body'].read()
        fast = passthrough_gzip_response(raw, accept_encoding)
        if fast is not None:
            return fast
        if raw[:2] == b'\x1f\x8b':
            raw = gzip.decompress(raw)
        return data_response(json.loads(raw), accept_encoding)
    except ClientError as exc:
        if exc.response['Error']['Code'] in ('NoSuchKey', '404'):
            return response(404, {'error': missing})
        raise
    except (ValueError, OSError, EOFError, zlib.error):
        return response(503, {'error': '服务暂时不可用，请稍后重试'})


def cookie(name, value='', age=0):
    return f'{name}={value}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age={age}'


def cookies_from(event):
    jar = SimpleCookie()
    jar.load('; '.join(event.get('cookies', [])))
    return {key: item.value for key, item in jar.items()}


class AccessClaims(NamedTuple):
    expires_at: float
    authenticated_at: float


class Session(NamedTuple):
    user: Optional[str]
    cookies: tuple[str, ...] = ()


class SessionUnavailable(Exception):
    pass


def finite_number(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    try:
        return math.isfinite(value)
    except OverflowError:
        return False


def access_claims(token):
    try:
        segment = token.split('.')[1]
        claims = json.loads(base64.urlsafe_b64decode(segment + '=' * (-len(segment) % 4)))
        if not isinstance(claims, dict):
            return None
        expires = claims.get('exp')
        authenticated = claims.get('auth_time')
        now = time.time()
        if not all(finite_number(value) for value in (expires, authenticated)):
            return None
        if (claims.get('iss') != ISSUER or claims.get('client_id') != CLIENT
                or claims.get('token_use') != 'access'
                or authenticated <= 0 or authenticated > now + 30
                or expires <= authenticated or authenticated + SESSION_SECONDS <= now):
            return None
        return AccessClaims(expires, authenticated)
    except (ValueError, TypeError, KeyError, IndexError):
        return None


def current_user(token):
    claims = access_claims(token)
    if not claims or claims.expires_at <= time.time():
        return None
    try:
        return cognito.get_user(AccessToken=token)['Username']
    except ClientError as exc:
        if exc.response['Error']['Code'] in ('NotAuthorizedException', 'UserNotFoundException'):
            return None
        raise


def resolve_session(jar):
    token = jar.get(ACCESS, '')
    user = current_user(token)
    if user:
        return Session(user)
    signed_out = Session(None, (cookie(ACCESS), cookie(REFRESH)))
    refresh = jar.get(REFRESH)
    if not refresh:
        return signed_out
    claims = access_claims(token) if token else None
    if token and (not claims or claims.expires_at > time.time()):
        return signed_out
    try:
        result = cognito.admin_initiate_auth(UserPoolId=POOL, ClientId=CLIENT,
            AuthFlow='REFRESH_TOKEN_AUTH', AuthParameters={'REFRESH_TOKEN': refresh})
    except ClientError as exc:
        if exc.response['Error']['Code'] in ('NotAuthorizedException', 'UserNotFoundException',
                'InvalidParameterException', 'PasswordResetRequiredException', 'UserNotConfirmedException'):
            return signed_out
        raise
    tokens = result.get('AuthenticationResult')
    if not isinstance(tokens, dict):
        raise SessionUnavailable()
    renewed = tokens.get('AccessToken')
    expires_in = tokens.get('ExpiresIn')
    if (not isinstance(renewed, str) or not renewed
            or not finite_number(expires_in) or expires_in <= 0):
        raise SessionUnavailable()
    user = current_user(renewed)
    if not user:
        return signed_out
    claims = access_claims(renewed)
    now = time.time()
    age = int(min(expires_in, claims.expires_at - now,
                  claims.authenticated_at + SESSION_SECONDS - now))
    if age <= 0:
        return signed_out
    return Session(user, (cookie(ACCESS, renewed, age),))


def is_chip_data_path(path):
    # Exact private-data additions only. Existing Cognito validation runs first.
    return bool(re.fullmatch(r'/data/chips/(?:manifest\.json|[a-f0-9]{16}/(?:screening|\d{6})\.json|daily/(?:(?:manifest|status|concentration-publication|space-scan-publication)\.json|[a-f0-9]{16}/(?:screening|golden|concentration|concentration-v2|concentration-two-v1|space-scan-v1|\d{6})\.json))', path))


def handler(event, context):
    issued_cookies = []
    result = handle_request(event, context, issued_cookies)
    if issued_cookies:
        result['cookies'] = result.get('cookies', []) + issued_cookies
    return result


def handle_request(event, context, issued_cookies):
    headers = {k.lower(): v for k, v in event.get('headers', {}).items()}
    method = event.get('requestContext', {}).get('http', {}).get('method', '')
    path = event.get('rawPath', '')
    try:
        if method == 'OPTIONS':
            if headers.get('origin') != ORIGIN:
                return response(403, {'error': '来源不允许'})
            result = response(204, {})
            result['headers'].update({'access-control-allow-methods': 'GET, POST, OPTIONS',
                                      'access-control-allow-headers': 'Content-Type'})
            return result
        # Cookie-bearing writes require the exact site origin, not just CORS.
        if method == 'POST' and headers.get('origin') != ORIGIN:
            return response(403, {'error': '来源不允许'})
        jar = cookies_from(event)
        if method == 'POST' and path == '/auth/login':
            body = event.get('body', '')
            if event.get('isBase64Encoded'):
                body = base64.b64decode(body).decode()
            if len(body) > 4096:
                return response(400, {'error': '登录信息无效'})
            payload = json.loads(body)
            if not isinstance(payload, dict):
                return response(400, {'error': '请求格式无效'})
            username = payload.get('username', '')
            password = payload.get('password', '')
            if (not isinstance(username, str) or not re.fullmatch(r'[a-zA-Z0-9_.-]{3,64}', username)
                    or not isinstance(password, str) or not 1 <= len(password) <= 256):
                return response(401, {'error': '账号或密码不正确，或账号已停用'})
            try:
                result = cognito.admin_initiate_auth(UserPoolId=POOL, ClientId=CLIENT,
                    AuthFlow='ADMIN_USER_PASSWORD_AUTH',
                    AuthParameters={'USERNAME': username, 'PASSWORD': password})
            except ClientError as exc:
                if exc.response['Error']['Code'] in ('TooManyRequestsException', 'LimitExceededException'):
                    return response(429, {'error': '尝试次数过多，请稍后再试'})
                if exc.response['Error']['Code'] in ('NotAuthorizedException', 'UserNotFoundException',
                    'PasswordResetRequiredException', 'UserNotConfirmedException'):
                    return response(401, {'error': '账号或密码不正确，或账号已停用'})
                raise
            tokens = result.get('AuthenticationResult')
            if not tokens:
                return response(401, {'error': '请联系管理员完成账号设置'})
            return response(200, {'username': username}, [
                cookie(ACCESS, tokens['AccessToken'], tokens['ExpiresIn']),
                cookie(REFRESH, tokens['RefreshToken'], SESSION_SECONDS),
            ])
        if method == 'POST' and path == '/auth/logout':
            if jar.get(REFRESH):
                try:
                    cognito.revoke_token(Token=jar[REFRESH], ClientId=CLIENT)
                except ClientError as exc:
                    if exc.response['Error']['Code'] not in ('NotAuthorizedException', 'InvalidParameterException'):
                        raise
            return response(200, {'ok': True}, [cookie(ACCESS), cookie(REFRESH)])
        session = resolve_session(jar)
        issued_cookies.extend(session.cookies)
        user = session.user
        if not user:
            return response(401, {'error': '请先登录'})
        if method == 'GET' and path == '/auth/me':
            return response(200, {'username': user})
        if path == '/data/manual-board/board.json' and method in ('GET', 'POST'):
            key = 'data/manual-board/board.json'
            try:
                obj = s3.get_object(Bucket=BUCKET, Key=key)
                raw_doc = obj['Body'].read()
                if raw_doc[:2] == b'\x1f\x8b':
                    raw_doc = gzip.decompress(raw_doc)
                current = json.loads(raw_doc)
            except ClientError as exc:
                if exc.response['Error']['Code'] not in ('NoSuchKey', '404', 'AccessDenied'):
                    raise
                obj = {}
                current = {'schema': 'stock.manual-board.v1', 'revision': 0, 'updated_at': '', 'items': []}
            if method == 'GET':
                return data_response(current, headers.get('accept-encoding', ''))
            body = event.get('body', '')
            if event.get('isBase64Encoded'):
                body = base64.b64decode(body).decode()
            if len(body.encode()) > 512000:
                return response(400, {'error': '手工画线数据超过上限'})
            try:
                payload = json.loads(body)
                if (not isinstance(payload, dict) or payload.get('schema') != 'stock.manual-board.v1'
                        or type(payload.get('revision')) is not int or not isinstance(payload.get('items'), list)
                        or len(payload['items']) > 200):
                    raise ValueError('BOARD')
                if payload['revision'] != current.get('revision', 0):
                    return response(409, {'error': '云端刚有新保存，请刷新后再试'})
                stamp = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())
                seen_codes, prev_map, next_items = set(), {x.get('code'): x for x in current.get('items', []) if isinstance(x, dict)}, []
                for it in payload['items']:
                    if (not isinstance(it, dict) or not isinstance(it.get('code'), str) or not re.fullmatch(r'\d{6}', it['code'])
                            or it['code'] in seen_codes or not isinstance(it.get('name'), str) or not 1 <= len(it['name'].strip()) <= 40
                            or not isinstance(it.get('note', ''), str) or len(it.get('note', '')) > 300
                            or not isinstance(it.get('lines'), list) or len(it['lines']) > 24):
                        raise ValueError('ITEM')
                    seen_codes.add(it['code'])
                    clean_lines = []
                    for ln in it['lines']:
                        p = ln.get('price') if isinstance(ln, dict) else None
                        if (not isinstance(ln, dict) or not isinstance(ln.get('id'), str) or not 1 <= len(ln['id']) <= 48
                                or type(p) not in (int, float) or not (0 < p < 1e8)
                                or ln.get('style') not in ('major', 'mid', 'accent')
                                or (ln.get('label') is not None and (not isinstance(ln['label'], str) or len(ln['label']) > 24))):
                            raise ValueError('LINE')
                        entry = {'id': ln['id'], 'price': round(float(p), 4), 'style': ln['style']}
                        if ln.get('label'):
                            entry['label'] = ln['label'].strip()[:24]
                        clean_lines.append(entry)
                    prev_it = prev_map.get(it['code'])
                    unchanged = (prev_it is not None and prev_it.get('name') == it['name'].strip()
                                 and prev_it.get('note') == it.get('note', '') and prev_it.get('lines') == clean_lines)
                    next_items.append({
                        'code': it['code'], 'name': it['name'].strip(), 'note': it.get('note', ''), 'lines': clean_lines,
                        'updated_at': prev_it['updated_at'] if unchanged and prev_it.get('updated_at') else stamp,
                        'updated_by': prev_it['updated_by'] if unchanged and prev_it.get('updated_by') else user,
                    })
                updated = {'schema': 'stock.manual-board.v1', 'revision': current.get('revision', 0) + 1, 'updated_at': stamp, 'items': next_items}
                s3.put_object(Bucket=BUCKET, Key=key, Body=json.dumps(updated, ensure_ascii=False, separators=(',', ':')).encode(),
                              ContentType='application/json; charset=utf-8', CacheControl='no-store, private', ServerSideEncryption='AES256',
                              **({'IfMatch': obj['ETag']} if obj.get('ETag') else {'IfNoneMatch': '*'}))
                return data_response(updated, headers.get('accept-encoding', ''))
            except (ValueError, KeyError, TypeError):
                return response(400, {'error': '手工画线内容格式无效'})
            except ClientError as exc:
                if exc.response['Error']['Code'] in ('PreconditionFailed', 'ConditionalRequestConflict', '412'):
                    return response(409, {'error': '云端刚有新保存，请刷新后再试'})
                raise
        if method == 'GET' and re.fullmatch(r'/data/cycle-bottom/(?:(?:manifest|status)\.json|[a-f0-9]{16}/analysis\.json)', path):
            try:
                obj = s3.get_object(Bucket=BUCKET, Key=path.lstrip('/'))
                raw = obj['Body'].read(8 * 1024 * 1024 + 1)
                if len(raw) > 8 * 1024 * 1024:
                    raise ValueError('Cycle stored payload exceeds its bound')
                if raw[:2] == b'\x1f\x8b':
                    with gzip.GzipFile(fileobj=io.BytesIO(raw)) as stream:
                        raw = stream.read(8 * 1024 * 1024 + 1)
                if len(raw) > 8 * 1024 * 1024:
                    raise ValueError('Cycle decoded payload exceeds its bound')
                return data_response(json.loads(raw), headers.get('accept-encoding', ''))
            except ClientError as exc:
                if exc.response['Error']['Code'] == 'NoSuchKey':
                    return response(404, {'error': '周期观察数据尚未发布'})
                raise
            except (ValueError, UnicodeError, OSError, EOFError):
                return response(503, {'error': '周期观察数据暂不可用，请稍后重试'})
        if method == 'GET' and re.fullmatch(r'/data/triangles/daily/(?:(?:manifest|status)\.json|[a-f0-9]{16}/(?:screening|bundle-\d{3})\.json)', path):
            try:
                obj = s3.get_object(Bucket=BUCKET, Key=path.lstrip('/'))
                raw = obj['Body'].read(16 * 1024 * 1024 + 1)
                if len(raw) > 16 * 1024 * 1024:
                    raise ValueError('Triangle stored payload exceeds its bound')
                fast = passthrough_gzip_response(raw, headers.get('accept-encoding', ''))
                if fast is not None:
                    return fast
                if raw[:2] == b'\x1f\x8b':
                    with gzip.GzipFile(fileobj=io.BytesIO(raw)) as stream:
                        raw = stream.read(16 * 1024 * 1024 + 1)
                return triangle_response(raw, headers.get('accept-encoding', ''))
            except ClientError as exc:
                if exc.response['Error']['Code'] == 'NoSuchKey':
                    return response(404, {'error': '每日三角结果尚未发布'})
                raise
            except (ValueError, UnicodeError, OSError, EOFError):
                return response(503, {'error': '服务暂时不可用，请稍后重试'})
        if method == 'GET' and re.fullmatch(r'/data/trend-volume/(?:manifest\.json|[a-f0-9]{16}/(?:summary|\d{6})\.json|daily/(?:(?:manifest|status)\.json|[a-f0-9]{16}/(?:screening|[0-9]{6})\.json))', path):
            return daily_snapshot(path, headers.get('accept-encoding', ''), '该研究快照尚未发布')
        if method == 'GET' and re.fullmatch(r'/data/golden-projection/daily/(?:(?:manifest|status)\.json|[a-f0-9]{16}/(?:screening|[0-9]{6}|sh000001|sz399006)\.json)', path):
            return daily_snapshot(path, headers.get('accept-encoding', ''), '每日画线结果尚未发布')
        # Daily visual-review data and shared annotations stay behind the same
        # Cognito validation. Only the exact twenty symbols may be written.
        annotation = re.fullmatch(r'/data/golden-workbench/annotations/(sh000001|\d{6})\.json', path)
        if annotation and method in ('GET','POST'):
            from backend.golden.annotations import apply, empty, calibration_context, day, Conflict, Forbidden
            from backend.chips.history import read_json
            from backend.chips.price_geometry import GEOMETRY_VERSION
            from backend.golden.watchlist import SYMBOLS
            symbol=annotation.group(1)
            if symbol not in SYMBOLS: return response(404, {'error':'不在固定核对名单中'})
            key=path.lstrip('/')
            try:
                obj=s3.get_object(Bucket=BUCKET,Key=key)
                document=json.loads(obj['Body'].read())
            except ClientError as exc:
                if exc.response['Error']['Code']!='NoSuchKey': raise
                obj={};document=empty(symbol)
            if method=='GET': return data_response(document,headers.get('accept-encoding',''))
            body=event.get('body','')
            if event.get('isBase64Encoded'): body=base64.b64decode(body).decode()
            if len(body.encode())>16000: return response(400,{'error':'保存内容过长'})
            try:
                payload=json.loads(body);automatic=None
                if (not isinstance(payload,dict) or type(payload.get('revision')) is not int
                        or payload.get('kind') not in ('drawing','review','calibration')):
                    raise ValueError('KIND')
                reference=payload if payload['kind']=='review' else payload.get('drawing')
                if not isinstance(reference,dict): raise ValueError('REFERENCE')
                dataset=reference.get('dataset_id')
                if not isinstance(dataset,str) or not re.fullmatch(r'[a-f0-9]{16}',dataset): raise ValueError('DATASET')
                as_of=day(reference.get('as_of'))
                example=read_json(s3,BUCKET,f'data/golden-workbench/{dataset}/{symbol}.json')
                if (not isinstance(example,dict) or example.get('schema')!='stock.golden.example.v1'
                        or example.get('symbol')!=symbol or example.get('dataset_id')!=dataset
                        or example.get('as_of')!=as_of): raise ValueError('EXAMPLE_IDENTITY')
                if 'price_geometry' in example and example['price_geometry']!=GEOMETRY_VERSION:
                    return response(409,{'error':'该批次价格坐标版本不兼容，请刷新页面或选择新批次；当前草稿仍保留'})
                if (('price_geometry' in reference)!=('price_geometry' in example)
                        or ('price_geometry' in reference and reference['price_geometry']!=example['price_geometry'])):
                    return response(409,{'error':'画线价格坐标与数据批次不一致，请刷新页面或选择新批次；当前草稿仍保留'})
                if payload['kind']=='calibration':
                    drawing=reference;review=payload.get('review')
                    if not isinstance(review,dict): raise ValueError('CALIBRATION_FIELDS')
                    candles={r['date']:r for r in example.get('history',[])}
                    from decimal import Decimal
                    from backend.golden.annotations import point
                    if not isinstance(drawing.get('points'),list): raise ValueError('POINTS')
                    for value in drawing['points']:
                        p=point(value);bar=candles.get(p['date'])
                        if not bar or (p['field']!='custom' and Decimal(p['price'])!=Decimal(str(bar[p['field']]))): raise ValueError('POINT_NOT_IN_SAVED_CANDLE')
                    automatic=calibration_context(example,review.get('auto_mode'),review.get('axis_id'),example.get('price_geometry'))
                updated=apply(document,payload,user,symbol,automatic=automatic)
                s3.put_object(Bucket=BUCKET,Key=key,Body=json.dumps(updated,ensure_ascii=False).encode(),
                    ContentType='application/json; charset=utf-8',**({'IfMatch':obj['ETag']} if obj.get('ETag') else {'IfNoneMatch':'*'}))
                return data_response(updated,headers.get('accept-encoding',''))
            except Conflict as exc: return response(409,{'error':str(exc)})
            except Forbidden as exc: return response(403,{'error':str(exc)})
            except (ValueError,KeyError,TypeError,OSError,EOFError): return response(400,{'error':'画线或批注信息无效，请检查选点与内容'})
            except ClientError as exc:
                if exc.response['Error']['Code'] in ('PreconditionFailed','ConditionalRequestConflict'):
                    return response(409,{'error':'云端刚有新保存，请刷新后重试；当前草稿仍保留'})
                if exc.response['Error']['Code']=='NoSuchKey': return response(400,{'error':'本轮自动结果批次不存在，请刷新后重试；当前草稿仍保留'})
                raise
        if method=='GET' and re.fullmatch(r'/data/golden-workbench/(?:(?:manifest|status)\.json|[a-f0-9]{16}/(?:manifest|sh000001|\d{6})\.json)',path):
            try:
                obj=s3.get_object(Bucket=BUCKET,Key=path.lstrip('/')); raw=obj['Body'].read()
                fast=passthrough_gzip_response(raw,headers.get('accept-encoding',''))
                if fast is not None: return fast
                if raw[:2]==b'\x1f\x8b': raw=gzip.decompress(raw)
                return data_response(json.loads(raw),headers.get('accept-encoding',''))
            except ClientError as exc:
                if exc.response['Error']['Code']=='NoSuchKey': return response(404,{'error':'该日期的核对结果尚未发布'})
                raise
        historical = re.fullmatch(r'/data/chips/daily/([a-f0-9]{16})/(\d{6})/history/(\d{4}-\d{2}-\d{2})\.json', path)
        if method == 'GET' and historical:
            from backend.chips.history import load_history, load_history_batch, ImmutableHistoryStore
            global _history_store
            if _history_store is None:
                _history_store = ImmutableHistoryStore(s3)
            try:
                query = event.get('queryStringParameters') or {}
                if query and query != {'batch':'8'}:
                    return response(400, {'error':'历史读取参数无效'})
                load = load_history_batch if query else load_history
                value = load(_history_store, BUCKET, *historical.groups())
                return data_response(value, headers.get('accept-encoding', ''))
            except ValueError as exc:
                return response(422, {'error': '该日期筹码暂无法核实，请选择其他日期。', 'reason': str(exc)[:180]})
            except (OSError, EOFError, zlib.error, KeyError, AttributeError, TypeError):
                return response(503, {'error': '服务暂时不可用，请稍后重试'})
            except ClientError as exc:
                if exc.response['Error']['Code'] in ('NoSuchKey', '404'):
                    return response(404, {'error': '该股票历史行情尚未发布'})
                raise
        if method == 'GET' and is_chip_data_path(path):
            try:
                obj = s3.get_object(Bucket=BUCKET, Key=path.lstrip('/'))
                raw = obj['Body'].read()
                fast = passthrough_gzip_response(raw, headers.get('accept-encoding', ''))
                if fast is not None:
                    return fast
                if raw[:2] == b'\x1f\x8b':
                    raw = gzip.decompress(raw)
                return data_response(json.loads(raw), headers.get('accept-encoding', ''))
            except ClientError as exc:
                if exc.response['Error']['Code'] in ('NoSuchKey', '404'):
                    return response(404, {'error': '筹码数据尚未发布'})
                raise
            except (ValueError, OSError, EOFError, zlib.error):
                return response(503, {'error': '服务暂时不可用，请稍后重试'})
        if method == 'GET' and re.fullmatch(r'/data/(manifest|stocks|collection-status|\d{4}-\d{2}-\d{2})\.json', path):
            try:
                if re.fullmatch(r'/data/\d{4}-\d{2}-\d{2}\.json', path):
                    # GetObject without ListBucket conceals missing keys as
                    # AccessDenied. The committed catalog is the publication
                    # authority; keep a real saved-object failure as 503.
                    catalog = s3.get_object(Bucket=BUCKET, Key='data/manifest.json')
                    try:
                        manifest = json.loads(catalog['Body'].read())
                    except ValueError:
                        return response(503, {'error': '服务暂时不可用，请稍后重试'})
                    if not isinstance(manifest, dict) or not isinstance(manifest.get('dates'), list):
                        return response(503, {'error': '服务暂时不可用，请稍后重试'})
                    filename = path.rsplit('/', 1)[1]
                    if not any(isinstance(entry, dict) and entry.get('date') == filename[:-5]
                               and entry.get('file') == filename for entry in manifest['dates']):
                        return response(404, {'error': '数据尚未保存'})
                obj = s3.get_object(Bucket=BUCKET, Key=path.lstrip('/'))
                return data_response(json.loads(obj['Body'].read()), headers.get('accept-encoding', ''))
            except ClientError as exc:
                if exc.response['Error']['Code'] == 'NoSuchKey':
                    return response(404, {'error': '数据尚未保存'})
                raise
        return response(404, {'error': '接口不存在'})
    except (ValueError, TypeError, UnicodeError):
        return response(400, {'error': '请求格式无效'})
    except (BotoCoreError, ClientError, SessionUnavailable):
        return response(503, {'error': '服务暂时不可用，请稍后重试'})
