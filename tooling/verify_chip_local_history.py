"""Real saved inputs: browser arithmetic must match original server bit for bit."""
import argparse,json,subprocess,sys
from pathlib import Path
import boto3
ROOT=Path(__file__).resolve().parents[1];sys.path.insert(0,str(ROOT))
from backend.chips.history import load_history,ImmutableHistoryStore,CALENDARS,read_json,previous_session
from backend.chips.eastmoney_model import VERSION
parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument('--calendar-only',action='store_true',help='Offline parity check without AWS or output files')
parser.add_argument('--profile',default='stock-dev')
parser.add_argument('--out',type=Path,default=ROOT/'outputs/chips-local-preview-20261020')
args=parser.parse_args()
assert json.loads((ROOT/'src/lib/chip-history-calendar.json').read_text())==json.loads(json.dumps(CALENDARS))
assert previous_session('2027-01-04')=='2026-12-31'
if args.calendar_only:
    print('Calendar parity OK:', sorted(CALENDARS))
    raise SystemExit(0)
OUT=args.out.resolve();OUT.mkdir(exist_ok=True,parents=True)
s=boto3.Session(profile_name=args.profile,region_name='us-east-1');assert s.client('sts').get_caller_identity()['Account']=='838775535952'
client=s.client('s3');bucket='stock-private-access-databucket-bmzud610gtex'
manifest=json.loads(client.get_object(Bucket=bucket,Key='data/chips/daily/manifest.json')['Body'].read());dataset=manifest['dataset_id']
store=ImmutableHistoryStore(client);cases=[]
for code in ['000573','600812','000725','000001','000576','920196']:
    frame=read_json(store,bucket,f'data/chips/daily/{dataset}/{code}.json')
    days=[r['date'] for r in frame['history'][209:] if r['date']<frame['as_of']]
    expected={}
    for day in days:expected[day]=load_history(store,bucket,dataset,code,day)
    cases.append({'stock':frame,'expected':expected})
(OUT/'real-parity-input.json').write_text(json.dumps(cases,ensure_ascii=False,separators=(',',':')),encoding='utf-8')
print(json.dumps({'dataset':dataset,'stocks':len(cases),'dates':sum(len(c['expected']) for c in cases),'model_version':VERSION}),flush=True)
result=subprocess.run(['node','--experimental-strip-types','tooling/verify_chip_local_history.mjs',str(OUT)],cwd=ROOT)
raise SystemExit(result.returncode)
