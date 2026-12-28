"""ALL_VALUES_INVENTED: a worker with no completion must not block the lease."""
import concurrent.futures,hashlib,io,json,os,tempfile,unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch
from backend.chips.runner import run,main,encoded
from test_chip_daily_v1 import Memory,FakeSource,DAYS,LINES

class HeartbeatV4(unittest.TestCase):
    def test_previous_session_gap_is_missing_and_bound_to_the_immutable_screen(self):
        store=Memory()
        with patch('test_chip_daily_v1.LINES',LINES[:-2]+LINES[-1:]),patch('backend.chips.runner.Source',FakeSource):
            value=run(store,as_of=DAYS[-1],max_minutes=3,workers=1)
        self.assertEqual(value['model_ready'],0)
        manifest=store.data['data/chips/daily/manifest.json']
        screen=store.data[f'data/chips/daily/{manifest["dataset_id"]}/screening.json']
        self.assertEqual(manifest['screening_sha256'],hashlib.sha256(encoded(screen)).hexdigest())
        self.assertEqual(manifest['input_repair']['model_missing_count'],1)
        self.assertEqual(manifest['input_repair']['historical_gap_count'],1)
        self.assertEqual(screen['rows'][0]['chip_status'],'MISSING')
        self.assertFalse(manifest['operational_complete'])

    def test_unconfirmed_historical_gap_requires_current_evidence_before_excluding_repair(self):
        class GapSource(FakeSource):
            def history(self,stock,day):
                body,_,_=super().history(stock,day)
                body['data']['klines']=LINES[:-3]
                body['confirmed_no_trade_sessions']=confirmed
                raw=json.dumps(body).encode()
                return body,{'provider':'BAOSTOCK_0.9.3','sha256':hashlib.sha256(raw).hexdigest()},raw
        for confirmed,expected in ((DAYS[-2:],1),(DAYS[-2:-1],0)):
            store=Memory()
            with patch('backend.chips.runner.Source',GapSource):
                run(store,as_of=DAYS[-1],max_minutes=3,workers=1)
            manifest=store.data['data/chips/daily/manifest.json']
            frame=store.data[f'data/chips/daily/{manifest["dataset_id"]}/000607.json']
            self.assertIn('UNCONFIRMED_NO_TRADE_GAP:'+DAYS[-2],frame['reasons'])
            self.assertEqual(manifest['input_repair']['model_missing_count'],1)
            self.assertEqual(manifest['input_repair'].get('historical_gap_count',0),expected)

    def test_only_a_new_target_commit_signals_downstream(self):
        with tempfile.TemporaryDirectory() as folder:
            path=Path(folder)/'outputs'
            for outcome in ('CHECKPOINT_SAVED','LEASE_HELD','ALREADY_COMMITTED','COMMITTED'):
                path.write_text('')
                with patch('backend.chips.runner.Storage'),patch('backend.chips.runner.target_day',return_value=DAYS[-1]),\
                        patch('backend.chips.runner.run',return_value={'outcome':outcome,'as_of':DAYS[-1]}),\
                        patch('sys.argv',['runner','--bucket','INVENTED']),patch.dict(os.environ,{'GITHUB_OUTPUT':str(path)}),\
                        redirect_stdout(io.StringIO()):
                    main()
                self.assertEqual(path.read_text(),'published=true\n' if outcome=='COMMITTED' else '')

    def test_parent_renews_while_no_worker_completes(self):
        store=Memory();clock=[1000.0];calls=[];real_wait=concurrent.futures.wait
        def bounded_wait(active,*,timeout,return_when):
            calls.append(timeout)
            if len(calls)==1:
                clock[0]+=61
                return set(),set(active)
            self.assertGreaterEqual(store.writes.count('collector/chips/lease.json'),2)
            return real_wait(active,timeout=timeout,return_when=return_when)
        with patch('backend.chips.runner.Source',FakeSource),patch('backend.chips.runner.time.monotonic',lambda:clock[0]),patch('backend.chips.runner.concurrent.futures.wait',bounded_wait):
            value=run(store,as_of=DAYS[-1],max_minutes=3,workers=1)
        self.assertEqual(value['outcome'],'COMMITTED')
        self.assertEqual(calls,[30,30])

    def test_state_checkpoint_does_not_flush_every_few_stocks_and_retries_transient_in_place(self):
        class MultiFlaky(FakeSource):
            failed_once=set()
            def universe(self):
                return [{**FakeSource().universe()[0][0],'code':f'{i:06d}'} for i in range(1,46)],[]
            def history(self,stock,day):
                if stock['code']=='000007' and stock['code'] not in self.failed_once:
                    self.failed_once.add(stock['code'])
                    raise ConnectionError('INVENTED_TRANSIENT_GLITCH')
                return super().history(stock,day)
        store=Memory()
        with patch('backend.chips.runner.Source',MultiFlaky):
            value=run(store,as_of=DAYS[-1],max_minutes=10,workers=4)
        self.assertEqual(value['outcome'],'COMMITTED')
        self.assertEqual(value['model_ready'],45)
        self.assertEqual(store.writes.count('data/chips/daily/manifest.json'),1)
        # Only initial state + final checkpoint (not 4x every 20 stocks).
        self.assertLessEqual(store.writes.count('collector/chips/state.json'),2)

    def test_eastmoney_universe_filters_delisted_pending_ipo_bonds_and_future_listings(self):
        from backend.chips.source import Source
        base = [
            {'f2': 10.5, 'f8': 1.0, 'f12': '600001', 'f13': 1, 'f14': 'ActiveSH', 'f26': 19990101, 'f124': 1, 'f148': 1089},
            {'f2': '-', 'f8': 0.0, 'f12': '000877', 'f13': 0, 'f14': 'SuspendedActive', 'f26': 19990107, 'f124': 1, 'f148': 1089},
            {'f2': 20.0, 'f8': 1.0, 'f12': '300001', 'f13': 0, 'f14': 'ChiNext', 'f26': 20091030, 'f124': 1, 'f148': 1},
            {'f2': 30.0, 'f8': 1.0, 'f12': '688001', 'f13': 1, 'f14': 'STAR', 'f26': 20190722, 'f124': 1, 'f148': 577},
            {'f2': 15.0, 'f8': 1.0, 'f12': '920001', 'f13': 0, 'f14': 'BSEActive', 'f26': 20211115, 'f124': 1, 'f148': 65},
            {'f2': '-', 'f8': 0.0, 'f12': '000003', 'f13': 0, 'f14': 'PTDelisted', 'f26': 19910703, 'f124': 1, 'f148': 2},
            {'f2': '-', 'f8': 0.0, 'f12': '301639', 'f13': 0, 'f14': 'PendingIPO', 'f26': '-', 'f124': 1, 'f148': 16},
            {'f2': '-', 'f8': 0.0, 'f12': '920113', 'f13': 0, 'f14': 'PendingBSE', 'f26': '-', 'f124': 1, 'f148': 1},
            {'f2': '-', 'f8': 0.0, 'f12': '810011', 'f13': 0, 'f14': 'BSEBond', 'f26': 20250909, 'f124': 1, 'f148': 1},
            {'f2': 80.0, 'f8': 1.0, 'f12': '920319', 'f13': 0, 'f14': 'FutureIPO', 'f26': 20261203, 'f124': 1, 'f148': 65},
        ]
        filler = [{'f2': 5.0, 'f8': 0.5, 'f12': f'{601000+i:06d}', 'f13': 1, 'f14': f'S{i}', 'f26': 20100101, 'f124': 1, 'f148': 1} for i in range(1000)]
        all_rows = base + filler
        src = Source()
        def fake_read(url):
            pn = int(url.split('pn=')[1].split('&')[0])
            chunk = all_rows[(pn-1)*100:pn*100]
            return {'data': {'total': len(all_rows), 'diff': chunk}}, {'url': url}, b'{}'
        src.read = fake_read
        stocks, _ = src.universe('2026-12-02')
        codes = {s['code'] for s in stocks}
        self.assertEqual(len(stocks), 1005)
        for keep in ('600001', '000877', '300001', '688001', '920001'):
            self.assertIn(keep, codes)
        for drop in ('000003', '301639', '920113', '810011', '920319'):
            self.assertNotIn(drop, codes)
