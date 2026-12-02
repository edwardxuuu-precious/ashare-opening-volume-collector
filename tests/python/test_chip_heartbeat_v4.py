"""ALL_VALUES_INVENTED: a worker with no completion must not block the lease."""
import concurrent.futures,unittest
from unittest.mock import patch
from backend.chips.runner import run
from test_chip_daily_v1 import Memory,FakeSource,DAYS

class HeartbeatV4(unittest.TestCase):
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
