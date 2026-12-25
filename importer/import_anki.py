"""Copy an Anki collection into the flashcards database.

Reads a temporary copy of the collection; the original is never opened for
writing. Signs in as you, so it can only touch your own rows. Safe to re-run:
each run replaces what came from Anki and keeps what you made in the app.
"""
import argparse, getpass, hashlib, json, mimetypes, os, shutil, sqlite3, sys, tempfile, uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path

import requests
from requests.adapters import HTTPAdapter
from anki.collection import Collection
from urllib3.util.retry import Retry

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "backup"))
import backup

DEFAULT = Path.home() / "Library/Application Support/Anki2/User 1/collection.anki2"
STATES = {0: "new", 1: "learning", 2: "review", 3: "relearning"}
CHUNK = 500
SCHEMA, BUCKET = "flashcards", "flashcards-media"  # as in database/setup.sql


def iso(seconds):
    return datetime.fromtimestamp(seconds, timezone.utc).isoformat()


def copy_collection(src: Path, dest: Path) -> Path:
    """Take a consistent snapshot, even if Anki has the collection open."""
    out = dest / "collection.anki2"
    try:
        con = sqlite3.connect(f"{src.as_uri()}?mode=ro", uri=True, timeout=5)
        copy = sqlite3.connect(out)
        con.backup(copy)
        copy.close()
        con.close()
    except sqlite3.OperationalError as e:
        sys.exit(f"Can't read the collection ({e}). Quit Anki and try again.")
    return out


def local_timezone() -> str:
    return os.path.realpath("/etc/localtime").split("zoneinfo/")[-1]


def card_rows(col, today, where=""):
    """Cards as this app stores them. `today` is Anki's current study day."""
    db = col.db

    def day(n):
        return (today + timedelta(days=n - col.sched.today)).isoformat()

    last_review = dict(db.all("select cid,max(id) from revlog where ease>0 group by cid"))
    rows = []
    for cid, nid, did, ord_, type_, queue, due, ivl, reps, lapses, left, data in db.all(
            "select id,nid,did,ord,type,queue,due,ivl,reps,lapses,left,data from cards " + where):
        extra = json.loads(data) if data else {}
        last = extra.get("lrt") or (last_review[cid] / 1000 if cid in last_review else None)
        if type_ != 0 and not extra.get("s"):
            # Not reviewed since FSRS was turned on: ask Anki for the values it would use.
            m = col._backend.compute_memory_state(cid)
            if m.HasField("state"):
                extra |= {"s": m.state.stability, "d": m.state.difficulty}
        # Learning cards store a timestamp in "due"; day-scheduled ones a day number.
        timed = type_ in (1, 3) and due > 1_000_000_000
        rows.append({
            "anki_id": cid, "note_anki_id": nid, "deck_anki_id": did, "template_ord": ord_,
            "state": STATES[type_], "suspended": queue == -1,
            "new_position": due if type_ == 0 else None,
            "due_at": iso(due) if timed else None,
            "due_on": day(due) if type_ != 0 and not timed else None,
            "interval_days": max(ivl, 0), "steps_left": left % 1000,
            "stability": extra.get("s"), "difficulty": extra.get("d"),
            "last_review_at": iso(last) if last else None, "reps": reps, "lapses": lapses})
    return rows


def read_collection(path: Path):
    """Return (rows by kind, study day, Anki's own due counts per deck)."""
    col = Collection(str(path))
    try:
        db, sched = col.db, col.sched
        today = (datetime.fromtimestamp(sched.day_cutoff) - timedelta(days=1)).date()

        preset = col.decks.get_config(1)
        params = next((preset[k] for k in ("fsrsParams6", "fsrsParams5", "fsrsWeights") if preset.get(k)), None)
        rows = {"settings": [{
            "timezone": local_timezone(), "rollover_hour": col.get_config("rollover", 4),
            "desired_retention": preset.get("desiredRetention", 0.9), "fsrs_params": params,
            "learning_steps_min": preset["new"]["delays"], "relearning_steps_min": preset["lapse"]["delays"],
            "max_interval_days": preset["rev"]["maxIvl"]}]}

        rows["decks"] = []
        for d in col.decks.all():
            if d["dyn"]:
                sys.exit(f"'{d['name']}' is a filtered deck. Empty and delete it in Anki first.")
            conf = col.decks.config_dict_for_deck_id(d["id"])
            rows["decks"].append({"anki_id": d["id"], "name": d["name"],
                                  "new_per_day": conf["new"]["perDay"], "reviews_per_day": conf["rev"]["perDay"]})

        field_names = {}
        rows["note_types"] = []
        for m in col.models.all():
            if not db.scalar("select 1 from notes where mid=? limit 1", m["id"]):
                continue
            field_names[m["id"]] = [f["name"] for f in m["flds"]]
            rows["note_types"].append({
                "anki_id": m["id"], "name": m["name"], "field_names": field_names[m["id"]], "css": m["css"],
                "templates": [{"name": t["name"], "front": t["qfmt"], "back": t["afmt"]} for t in m["tmpls"]]})

        rows["notes"] = [{
            "anki_id": nid, "note_type_anki_id": mid, "created_at": iso(nid / 1000), "tags": tags.split(),
            "fields": dict(zip(field_names[mid], flds.split("\x1f"), strict=True))}
            for nid, mid, tags, flds in db.all("select id,mid,tags,flds from notes")]

        rows["cards"] = card_rows(col, today)

        rows["reviews"] = [{
            "anki_id": rid, "card_anki_id": cid, "reviewed_at": iso(rid / 1000), "rating": ease, "kind": kind,
            "interval": ivl, "last_interval": last_ivl, "duration_ms": ms}
            for rid, cid, ease, kind, ivl, last_ivl, ms in
            db.all("select id,cid,ease,type,ivl,lastIvl,time from revlog")]

        due = {}

        def walk(node):
            if node.deck_id:
                due[node.deck_id] = node.review_uncapped
            for child in node.children:
                walk(child)
        walk(sched.deck_due_tree())
        return rows, today.isoformat(), due
    finally:
        col.close()


class Api:
    def __init__(self, url, key, email, password):
        self.url, self.key = url.rstrip("/"), key
        # One pool of reused connections: media is thousands of small requests.
        self.http = requests.Session()
        retry = Retry(total=5, backoff_factor=1, status_forcelist=(429, 502, 503, 504), allowed_methods=("GET",))
        for scheme in ("https://", "http://"):
            self.http.mount(scheme, HTTPAdapter(pool_maxsize=8, max_retries=retry))
        r = self.http.post(f"{self.url}/auth/v1/token?grant_type=password", headers={"apikey": key},
                          json={"email": email, "password": password}, timeout=30)
        if not r.ok:
            sys.exit(f"Sign-in failed: {r.text}")
        self.token, self.user = r.json()["access_token"], r.json()["user"]["id"]

    def call(self, method, path, **kw):
        headers = {"apikey": self.key, "Authorization": f"Bearer {self.token}",
                   "Accept-Profile": SCHEMA, "Content-Profile": SCHEMA, **kw.pop("headers", {})}
        r = self.http.request(method, self.url + path, headers=headers, timeout=200, **kw)
        if not r.ok:
            raise RuntimeError(f"{method} {path}: {r.status_code} {r.text[:500]}")
        return r.json() if r.content else None


def keep_deck_names(api: Api, decks: list):
    """Decks already in the app keep the name and place they have there; a new subdeck follows its parent."""
    known = {d["anki_id"]: d["name"] for d in api.call("GET", "/rest/v1/decks?select=anki_id,name") if d["anki_id"]}
    names = {}
    for d in sorted(decks, key=lambda d: d["name"].count("::")):
        parent, _, last = d["name"].rpartition("::")
        names[d["name"]] = known.get(d["anki_id"]) or (f"{names.get(parent, parent)}::{last}" if parent else last)
    for d in decks:
        d["name"] = names[d["name"]]
    # A new deck in Anki may share its name with one that was renamed in the app.
    taken = {d["name"] for d in decks if d["anki_id"] in known}
    for d in decks:
        if d["anki_id"] not in known:
            while d["name"] in taken:
                d["name"] += " (Anki)"
            taken.add(d["name"])


def leave_out_deleted(api: Api, rows: dict):
    """Skip decks deleted in the app, with their cards. Their review history still counts."""
    gone = {d["anki_id"] for d in api.call("GET", "/rest/v1/deleted_decks?select=anki_id&limit=1000")}
    before = {c["note_anki_id"] for c in rows["cards"]}
    rows["decks"] = [d for d in rows["decks"] if d["anki_id"] not in gone]
    rows["cards"] = [c for c in rows["cards"] if c["deck_anki_id"] not in gone]
    dropped = before - {c["note_anki_id"] for c in rows["cards"]}
    rows["notes"] = [n for n in rows["notes"] if n["anki_id"] not in dropped]
    if gone:
        print(f"Left out {len(gone)} decks you deleted in the app.")


def back_up_first(login, collection: Path, replace: bool):
    """Save what's in the app, and Anki's own file, before replacing anything. Ask if study would be lost."""
    client = backup.Client(*login)
    if not client.rows("cards"):
        return
    try:
        folder = Path(json.loads((backup.HOME / "config.json").read_text())["folder"])
    except FileNotFoundError:
        folder = Path(os.environ.get("FLASHCARDS_BACKUP_DIR") or Path.home() / "Flashcards Backups")
    stamp = f"{datetime.now():%H%M%S}"
    tables = backup.back_up(client, folder, f"before-import-{stamp}")
    shutil.copy(collection, folder / f"anki-{datetime.now():%Y-%m-%d}-{stamp}.anki2")
    from_anki = {c["id"] for c in tables["cards"] if c["anki_id"]}
    lost = [r for r in tables["reviews"] if r["anki_id"] is None and r["card_id"] in from_anki]
    if lost and not replace:
        days = sorted({r["reviewed_at"][:10] for r in lost})
        print(f"\nYou've done {len(lost):,} reviews in the app on cards from Anki ({days[0]} to {days[-1]}).\n"
              "Importing puts those cards back to how they are in Anki, and those reviews go.")
        if not sys.stdin.isatty() or input("Type replace to go ahead: ").strip().lower() != "replace":
            sys.exit("Nothing was changed.")


def upload_media(api: Api, folder: Path):
    have, start = {}, 0
    while True:
        page = api.call("GET", f"/rest/v1/media?select=filename,sha1&order=filename&limit=1000&offset={start}")
        have.update((m["filename"], m["sha1"]) for m in page)
        if not page:
            break
        start += len(page)

    def one(f: Path):
        body = f.read_bytes()
        sha1 = hashlib.sha1(body).hexdigest()
        if have.get(f.name) == sha1:
            return 0
        # Storage keys must be plain ASCII, so files are stored under their hash.
        path = f"{api.user}/{sha1}{f.suffix.lower() if f.suffix.isascii() else ''}"
        kind = mimetypes.guess_type(f.name)[0] or "application/octet-stream"
        api.call("POST", f"/storage/v1/object/{BUCKET}/{path}", data=body,
                 headers={"Content-Type": kind, "x-upsert": "true"})
        api.call("POST", "/rest/v1/media?on_conflict=user_id,filename",
                 json={"filename": f.name, "path": path, "sha1": sha1, "bytes": len(body)},
                 headers={"Prefer": "resolution=merge-duplicates,return=minimal"})
        return 1

    files = sorted(f for f in folder.iterdir() if f.is_file() and not f.name.startswith("."))
    sent = 0
    with ThreadPoolExecutor(8) as pool:
        for i, n in enumerate(pool.map(one, files), 1):
            sent += n
            if i % 500 == 0 or i == len(files):
                print(f"  media {i}/{len(files)}", flush=True)
    print(f"Media: {sent} uploaded, {len(files) - sent} already there.")


def sign_in_details():
    """The login saved by the backup setup, or ask."""
    env = os.environ.get
    if not env("SUPABASE_URL") and (backup.HOME / "config.json").exists():
        c = backup.config()
        return c["url"], c["key"], c["email"], backup.password(c["email"])
    return (env("SUPABASE_URL") or input("Supabase project URL: ").strip(),
            env("SUPABASE_KEY") or input("Publishable key: ").strip(),
            env("FLASHCARDS_EMAIL") or input("Email: ").strip(),
            env("FLASHCARDS_PASSWORD") or getpass.getpass("Password (hidden): "))


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--collection", type=Path, default=DEFAULT)
    p.add_argument("--media", type=Path, help="default: collection.media beside the collection")
    p.add_argument("--dry-run", action="store_true", help="read and count only; send nothing")
    p.add_argument("--replace", action="store_true", help="don't ask before replacing reviews done in the app")
    a = p.parse_args()

    with tempfile.TemporaryDirectory() as tmp:
        snapshot = copy_collection(a.collection, Path(tmp))
        rows, today, due = read_collection(snapshot)
        counts = {k: len(v) for k, v in rows.items()}
        print("Found:", ", ".join(f"{n} {k}" for k, n in counts.items() if k != "settings"))
        if a.dry_run:
            return
        login = sign_in_details()
        try:
            back_up_first(login, snapshot, a.replace)
        except RuntimeError as e:
            sys.exit(f"{e}\nNothing was changed.")
    api = Api(*login)

    upload_media(api, a.media or a.collection.parent / "collection.media")

    keep_deck_names(api, rows["decks"])
    leave_out_deleted(api, rows)
    counts = {k: len(v) for k, v in rows.items() if v}
    import_id = str(uuid.uuid4())
    for kind, items in rows.items():
        for i in range(0, len(items), CHUNK):
            api.call("POST", "/rest/v1/import_staging", headers={"Prefer": "return=minimal"},
                     json=[{"import_id": import_id, "kind": kind, "row": r} for r in items[i:i + CHUNK]])
        print(f"  sent {len(items)} {kind}", flush=True)
    result = api.call("POST", "/rest/v1/rpc/finish_import", json={"p_import": import_id, "p_expected": counts})
    print("Imported:", result)

    problems = [f"{k}: {result[k]} imported, {counts.get(k, 0)} sent" for k in result if result[k] != counts.get(k, 0)]
    names = {d["name"]: d["anki_id"] for d in rows["decks"]}
    for d in api.call("POST", "/rest/v1/rpc/deck_counts", json={"p_today": today}):
        # Compare with Anki's scheduler; app-made cards can add to a deck, never reduce it.
        if d["name"] in names and d["due_count"] < due.get(names[d["name"]], 0):
            problems.append(f"{d['name']}: {d['due_count']} due, Anki says {due[names[d['name']]]}")
    if problems:
        sys.exit("CHECK FAILED\n  " + "\n  ".join(problems))
    print("Checked: counts match, and due reviews agree with Anki.")


if __name__ == "__main__":
    main()
