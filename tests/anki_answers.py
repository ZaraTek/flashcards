"""Have Anki's own scheduler answer cards in a temporary copy of the collection,
and print what it did as JSON lines for compare-with-anki.js. Four rounds, so
cards move through learning, review, forgetting and relearning.

Anki also nudges due dates towards quieter days ("load balancer"), which depends
on every other card. That is off here unless --balanced is given.
"""
import json, random, sys, tempfile, time
from datetime import datetime, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent / "importer"))
from import_anki import DEFAULT, card_rows, copy_collection
from anki.collection import Collection
from anki.config_pb2 import ConfigKey
from anki.scheduler_pb2 import CardAnswer

random.seed(1)
with tempfile.TemporaryDirectory() as tmp:
    col = Collection(str(copy_collection(DEFAULT, Path(tmp))))
    col.set_config_bool(ConfigKey.Bool.LOAD_BALANCER_ENABLED, "--balanced" in sys.argv)
    today = (datetime.fromtimestamp(col.sched.day_cutoff) - timedelta(days=1)).date()
    ids = col.db.list("select id from cards where type != 0 and queue >= 0")
    ids += random.sample(col.db.list("select id from cards where type = 0"), 300)
    where = f"where id in ({','.join(map(str, ids))})"
    for rnd in range(4):
        before = {c["anki_id"]: c for c in card_rows(col, today, where)}
        lines = {}
        for cid in ids:
            st = col._backend.get_scheduling_states(cid)
            labels = list(col._backend.describe_next_states(st))
            rating = random.choice((1, 2, 3, 3, 4)) if rnd else random.choice((1, 2, 3, 4))
            now = time.time()
            col._backend.answer_card(CardAnswer(
                card_id=cid, current_state=st.current, new_state=getattr(st, ("again", "hard", "good", "easy")[rating - 1]),
                rating=rating - 1, answered_at_millis=int(now * 1000), milliseconds_taken=1000))
            days = {}
            for r, name in enumerate(("again", "hard", "good", "easy"), 1):
                n = getattr(st, name).normal
                kind = n.WhichOneof("kind")
                s = getattr(n, kind)
                days[r] = (s.review.scheduled_days if kind == "relearning" else
                           s.scheduled_days if kind == "review" else None)
            lines[cid] = {"round": rnd, "now": now, "before": before[cid], "rating": rating, "days": days, "labels": labels}
        log = {r[0]: r[1:] for r in col.db.all(f"select cid,ivl,lastIvl,type from revlog r {where.replace('id in', 'cid in')} and id=(select max(id) from revlog where cid=r.cid)")}
        for c in card_rows(col, today, where):
            print(json.dumps({**lines[c["anki_id"]], "after": c, "log": log[c["anki_id"]]}))
    col.close()
