import sys,unittest
from pathlib import Path
from datetime import datetime,timezone,timedelta
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"scripts"))
from track_fpl_managers import next_capture, merge_rows,merge_gameweeks
class TrackerTests(unittest.TestCase):
    def setUp(self):
        self.deadline=datetime(2026,12,26,11,tzinfo=timezone.utc)
        self.events=[{"id":17,"deadline_time":self.deadline.isoformat()},{"id":18,"deadline_time":(self.deadline+timedelta(days=4)).isoformat()}]
    def test_no_predeadline_capture(self):
        self.assertIsNone(next_capture(self.events,self.deadline-timedelta(minutes=1),None))
    def test_post_deadline_and_manual(self):
        self.assertEqual(next_capture(self.events,self.deadline+timedelta(hours=1),16)["id"],17)
        self.assertIsNone(next_capture(self.events,self.deadline+timedelta(hours=4),17))
        self.assertEqual(next_capture(self.events,self.deadline+timedelta(hours=4),16)["id"],17)
        self.assertEqual(next_capture(self.events,self.deadline+timedelta(hours=4),17,True)["id"],17)
    def test_deduplicate_and_preserve(self):
        r={"season":"2026-27","entry":1,"gw":17,"captain_id":411,"vice_id":2,"squad_ids":"1 2","points":0}
        new=dict(r,captain_id="",vice_id="",squad_ids="",points=70)
        m=merge_gameweeks([r],[new])
        self.assertEqual(len(m),1);self.assertEqual(m[0]["captain_id"],411);self.assertEqual(m[0]["points"],70)
        self.assertEqual(len(merge_rows([r],[r],["season","entry","gw"])),1)
if __name__=="__main__":unittest.main()

class BatchTests(unittest.TestCase):
    def test_resume_preserves_pinned_members_and_defers_failures(self):
        from track_fpl_managers import select_batch
        ids=list(range(1,1001))
        self.assertEqual(select_batch(ids,set(range(1,67)),[67],3),[68,69,70])
        self.assertEqual(select_batch(ids,set(ids),[],240),[])
        self.assertEqual(len(select_batch(ids,{1},[],240)),240)
