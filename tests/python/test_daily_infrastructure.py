import _bootstrap
import copy,json,unittest
from pathlib import Path
from deploy.collector.daily_infrastructure import make_template,ROOT
class DailyInfrastructureTests(unittest.TestCase):
 def test_stop_schedule_changes_no_existing_resources(self):
  current=json.loads((ROOT/'deploy/collector/template.json').read_text())
  for n in ['DailyStopRole','DailyStopSchedule']:current['Resources'].pop(n,None)
  before=copy.deepcopy(current);candidate=make_template(current,'collector')
  self.assertEqual(before,current)
  for k,v in before['Resources'].items():self.assertEqual(candidate['Resources'][k],v)
  stop=candidate['Resources']['DailyStopSchedule']['Properties']
  self.assertEqual(stop['ScheduleExpressionTimezone'],'Asia/Shanghai')
  self.assertEqual(stop['ScheduleExpression'],'cron(15 22 ? * MON-FRI *)')
  statement=candidate['Resources']['DailyStopRole']['Properties']['Policies'][0]['PolicyDocument']['Statement'][0]
  self.assertEqual(statement['Action'],'ec2:StopInstances')
  self.assertIn('${CollectorInstance}',statement['Resource']['Fn::Sub'])
 def test_retention_preserves_current_data_and_latest_backup(self):
  current={'Resources':{'DataBucket':{'Properties':{'VersioningConfiguration':{'Status':'Enabled'}}},'Function':{'Properties':{'Code':'must not change'}}}}
  candidate=make_template(current,'auth')
  self.assertEqual(candidate['Resources']['Function'],current['Resources']['Function'])
  rules=candidate['Resources']['DataBucket']['Properties']['LifecycleConfiguration']['Rules']
  by_id={r['Id']:r for r in rules}
  for rule_id,prefix in (
   ('stock-data-old-versions-seven-days','data/'),
   ('stock-backup-old-versions-seven-days','collector/checkpoint.tar.gz'),
   ('stock-imports-seven-days','collector/imports/'),
  ):
   self.assertEqual(by_id[rule_id]['Prefix'],prefix)
   self.assertEqual(by_id[rule_id]['NoncurrentVersionExpiration']['NoncurrentDays'],7)
  for rule_id,prefix in (
   ('stock-chips-old-versions-one-day','collector/chips/'),
   ('stock-chips-model-shards-old-versions-one-day','collector/chips/model-shards/'),
   ('stock-refresh-state-old-versions-one-day','collector/refresh-state.json'),
   ('stock-refresh-status-old-versions-one-day','collector/refresh-status.json'),
   ('stock-dispatcher-state-old-versions-one-day','collector/dispatcher-state.json'),
   ('stock-actions-state-old-versions-one-day','collector/actions-state.json'),
  ):
   self.assertEqual(by_id[rule_id]['Prefix'],prefix)
   nve=by_id[rule_id]['NoncurrentVersionExpiration']
   self.assertEqual(nve['NoncurrentDays'],1)
   self.assertEqual(nve['NewerNoncurrentVersions'],3)
  self.assertEqual(by_id['stock-chips-concentration-checkpoints-fourteen-days']['ExpirationInDays'],14)
  self.assertEqual(by_id['stock-chips-raw-old-versions-seven-days'], {
   'Id':'stock-chips-raw-old-versions-seven-days', 'Status':'Enabled', 'Prefix':'collector/chips/raw/',
   'NoncurrentVersionExpiration':{'NoncurrentDays':7}})
  self.assertTrue(by_id['stock-expired-delete-markers-cleanup']['ExpiredObjectDeleteMarker'])
  expiring={r['Prefix'] for r in rules if 'ExpirationInDays' in r}
  self.assertEqual(expiring,{'collector/imports/','collector/chips/concentration-two-v1/'})
 def test_versioned_bucket_bounds_noncurrent_versions_for_any_future_prefix(self):
  template=json.loads((ROOT/'deploy/auth/template.json').read_text())
  bucket=template['Resources']['DataBucket']['Properties']
  self.assertEqual(bucket['VersioningConfiguration']['Status'],'Enabled')
  enabled=[r for r in bucket['LifecycleConfiguration']['Rules'] if r.get('Status')=='Enabled']
  catchall=[
   r for r in enabled
   if r.get('Prefix')=='' and 'NoncurrentVersionExpiration' in r and 'ExpirationInDays' not in r
  ]
  self.assertEqual(len(catchall),1)
  self.assertEqual(catchall[0]['Id'],'stock-default-old-versions-seven-days')
  self.assertEqual(catchall[0]['NoncurrentVersionExpiration'],{'NoncurrentDays':7,'NewerNoncurrentVersions':5})
  nve=catchall[0]['NoncurrentVersionExpiration']
  self.assertLessEqual(nve['NoncurrentDays'],7)
  self.assertGreaterEqual(nve.get('NewerNoncurrentVersions',0),1)
  for future_key in ('collector/future-strategy/state.json','collector/new-cache.json','analytics/daily.json'):
   matching=[r for r in enabled if future_key.startswith(r.get('Prefix',''))]
   self.assertTrue(any('NoncurrentVersionExpiration' in r for r in matching),future_key)
   self.assertFalse(any('ExpirationInDays' in r for r in matching),future_key)
 def test_inline_template_size_and_exact_handler_source(self):
  import base64,io,re,zipfile
  template=json.loads((ROOT/'deploy/auth/template.json').read_text())
  self.assertLessEqual(len(json.dumps(template,separators=(',',':'),ensure_ascii=False).encode()),51200)
  function=template['Resources']['Function']['Properties']
  self.assertEqual(function['Handler'],'index.handler')
  code=function['Code']['ZipFile']
  self.assertIn('from _stock_auth_handler import handler',code)
  payload=re.search(r"_bundle64\.b64decode\('([A-Za-z0-9+/=]+)'\)",code).group(1)
  with zipfile.ZipFile(io.BytesIO(base64.b64decode(payload,validate=True))) as archive:
   self.assertEqual(archive.read('_stock_auth_handler.py'),(ROOT/'deploy/auth/handler.py').read_text().encode())
if __name__=='__main__':unittest.main()
