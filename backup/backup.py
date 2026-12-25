#!/usr/bin/python3
"""Back up the flashcards from Supabase to this Mac, once a day.

  backup.py setup         sign in once, make the first backup, and schedule the rest
  backup.py run [--now]   back up, unless today's is already there
  backup.py status        list the backups
  backup.py restore FILE  put a backup back (run database/restore.sql in Supabase first)
  backup.py uninstall     stop the schedule and forget the password; backups stay

Uses only what comes with macOS. The password is kept in the Mac's Keychain. Signs in as
you, so it can only reach your own rows. Backups hold your cards, history, decks and
settings, and one copy of each audio file and image. The AI key isn't included.
"""
import getpass, gzip, hashlib, json, mimetypes, os, plistlib, re, shutil, subprocess, sys, uuid
import urllib.error, urllib.parse, urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta
from pathlib import Path

HOME = Path(os.environ.get("FLASHCARDS_BACKUP_HOME") or Path.home() / "Library/Application Support/Flashcards Backup")
JOB = "local.flashcards.backup"
AGENT = Path.home() / f"Library/LaunchAgents/{JOB}.plist"
SCHEMA, BUCKET, PAGE, CHUNK = "flashcards", "flashcards-media", 1000, 500
TABLES = ["settings", "decks", "note_types", "notes", "cards", "reviews", "media", "deleted_decks"]
KEEP_DAILY = 30  # then the first backup of each month, for good


class Client:
    def __init__(self, url, key, email, password):
        self.url, self.key, self.token = url.rstrip("/"), key, None
        reply = self.call("POST", "/auth/v1/token?grant_type=password", {"email": email, "password": password})
        self.token, self.user = reply["access_token"], reply["user"]["id"]

    def call(self, method, path, body=None, raw=False, headers=None):
        h = {"apikey": self.key, "Accept-Profile": SCHEMA, "Content-Profile": SCHEMA, "Content-Type": "application/json", **(headers or {})}
        if self.token:
            h["Authorization"] = f"Bearer {self.token}"
        data = body if isinstance(body, bytes) or body is None else json.dumps(body).encode()
        for attempt in range(4):
            try:
                with urllib.request.urlopen(urllib.request.Request(self.url + path, data, h, method=method), timeout=200) as r:
                    got = r.read()
                return got if raw else json.loads(got) if got else None
            except urllib.error.HTTPError as e:
                why = e.read().decode(errors="replace")[:300]
                if method != "GET" or e.code not in (429, 500, 502, 503, 504) or attempt == 3:
                    raise RuntimeError(f"{method} {path.split('?')[0]}: {e.code} {why}") from None
            except OSError as e:
                if method != "GET" or attempt == 3:
                    raise RuntimeError(f"Couldn't reach Supabase ({e})") from None

    def rows(self, table):
        """Every row, in pages. Tables with an id are read by id, so changes meanwhile can't shift a page."""
        key = {"settings": "user_id", "media": "filename", "deleted_decks": "anki_id"}.get(table, "id")
        out = []
        while True:
            after = f"&id=gt.{out[-1]['id']}" if key == "id" and out else f"&offset={len(out)}" if out else ""
            page = self.call("GET", f"/rest/v1/{table}?select=*&order={key}&limit={PAGE}{after}")
            out += page
            if not page:
                return out


def check(t):
    """Stop if anything is missing, or refers to something that is."""
    ids = {k: {r["id"] for r in t[k]} for k in ("decks", "note_types", "notes", "cards")}
    bad = [c["id"] for c in t["cards"] if c["note_id"] not in ids["notes"] or c["deck_id"] not in ids["decks"]]
    bad += [n["id"] for n in t["notes"] if n["note_type_id"] not in ids["note_types"]]
    bad += [r["id"] for r in t["reviews"] if r["card_id"] is not None and r["card_id"] not in ids["cards"]]
    if bad or len(t["settings"]) != 1:
        raise RuntimeError(f"The copy doesn't add up ({len(bad)} loose ends), probably because cards were changing at the time.")


def fetch(client):
    for attempt in range(3):
        tables = {k: client.rows(k) for k in TABLES}
        try:
            check(tables)
            return tables
        except RuntimeError:
            if attempt == 2:
                raise


def save(folder, tables, label=""):
    """Write the file, read it back, and only then give it its name."""
    folder.mkdir(parents=True, exist_ok=True)
    out = folder / f"flashcards-{date.today()}{label and '-' + label}.json.gz"
    part = out.with_suffix(".part")
    with gzip.open(part, "wt", encoding="utf-8") as f:
        json.dump({"version": 1, "made_at": datetime.now().astimezone().isoformat(), "tables": tables}, f, ensure_ascii=False)
    if read(part) != tables:
        raise RuntimeError("The file didn't read back correctly.")
    os.replace(part, out)
    return out


def read(path):
    try:
        with gzip.open(path, "rt", encoding="utf-8") as f:
            got = json.load(f)
    except (OSError, EOFError, ValueError) as e:
        raise RuntimeError(f"Can't read {Path(path).name}: it's missing or damaged ({e}).") from None
    if got.get("version") != 1:
        raise RuntimeError("This isn't a flashcards backup.")
    return got["tables"]


def stored_name(m):
    return m["path"].split("/")[-1]


def save_files(client, folder, media, anki=Path.home() / "Library/Application Support/Anki2/User 1/collection.media"):
    """One copy of each audio file and image, taken from Anki's folder when it's the same file."""
    files = folder / "files"
    files.mkdir(parents=True, exist_ok=True)
    have = set(os.listdir(files))
    todo = list({stored_name(m): m for m in media if stored_name(m) not in have}.values())

    def one(m):
        local, body = anki / m["filename"], None
        if local.is_file():
            body = local.read_bytes()
        if body is None or hashlib.sha1(body).hexdigest() != m["sha1"]:
            body = client.call("GET", f"/storage/v1/object/{BUCKET}/{urllib.parse.quote(m['path'])}", raw=True)
            if hashlib.sha1(body).hexdigest() != m["sha1"]:
                raise RuntimeError(f"{m['filename']} arrived damaged.")
        part = files / f".{stored_name(m)}.part"
        part.write_bytes(body)
        os.replace(part, files / stored_name(m))

    with ThreadPoolExecutor(8) as pool:
        list(pool.map(one, todo))
    return len(todo)


def tidy(folder):
    """Keep the last 30 daily backups and the first of each month. Labelled ones are never removed."""
    daily = sorted(p for p in folder.iterdir() if re.fullmatch(r"flashcards-\d{4}-\d\d-\d\d\.json\.gz", p.name))
    months = {}
    for p in daily:
        months.setdefault(p.name[11:18], p)
    for p in daily[:-KEEP_DAILY]:
        if p not in months.values():
            p.unlink()


def config():
    try:
        return json.loads((HOME / "config.json").read_text())
    except FileNotFoundError:
        sys.exit("Run setup first: backup.py setup")


def password(email):
    if os.environ.get("FLASHCARDS_PASSWORD"):
        return os.environ["FLASHCARDS_PASSWORD"]
    r = subprocess.run(["/usr/bin/security", "find-generic-password", "-s", JOB, "-a", email, "-w"], capture_output=True, text=True)
    if r.returncode:
        raise RuntimeError("The password isn't in the Keychain. Run setup again.")
    return json.loads(r.stdout)


def remember(email, secret):
    # As JSON, so it's plain ASCII; as hex and through stdin, so it never shows in the process list.
    line = f'add-generic-password -U -s {JOB} -a "{email}" -l "Flashcards backup" -X {json.dumps(secret).encode().hex()}\n'
    r = subprocess.run(["/usr/bin/security", "-i"], input=line, capture_output=True, text=True)
    if r.returncode or password(email) != secret:
        sys.exit(f"Couldn't save the password in the Keychain. {r.stderr.strip()}")


def client_from(c):
    return Client(c["url"], c["key"], c["email"], password(c["email"]))


def back_up(client, folder, label=""):
    tables = fetch(client)
    new = save_files(client, folder, tables["media"])
    out = save(folder, tables, label)
    tidy(folder)
    print(f"{datetime.now():%Y-%m-%d %H:%M} Saved {out.name}: {len(tables['cards']):,} cards, {len(tables['reviews']):,} reviews, "
          f"{len(tables['media']):,} files ({new:,} new).", flush=True)
    return tables


def latest(folder):
    days = [p.name[11:21] for p in folder.glob("flashcards-*.json.gz")] if folder.exists() else []
    return date.fromisoformat(max(days)) if days else None


def run(now=False):
    c = config()
    folder = Path(c["folder"])
    if not now and (folder / f"flashcards-{date.today()}.json.gz").exists():
        return
    try:
        back_up(client_from(c), folder)
    except Exception as e:
        print(f"{datetime.now():%Y-%m-%d %H:%M} Failed: {e}", flush=True)
        last = latest(folder)
        # It tries again every few hours, so only speak up when that isn't helping.
        if not now and (last is None or date.today() - last >= timedelta(days=3)):
            subprocess.run(["/usr/bin/osascript", "-e",
                'display notification "No flashcards backup for 3 days or more. Ask Claude to check it." with title "Flashcards backup"'])
        sys.exit(1)


def setup(url, key, folder, schedule=True):
    email = os.environ.get("FLASHCARDS_EMAIL") or input("Flashcards login email: ").strip()
    if not re.fullmatch(r"[^\s\"\\]+@[^\s\"\\]+", email):
        sys.exit("That isn't an email address.")
    client = None
    for attempt in range(3):
        secret = os.environ.get("FLASHCARDS_PASSWORD") or getpass.getpass("Password (hidden as you type): ")
        try:
            client = Client(url, key, email, secret)
            break
        except RuntimeError as e:
            if "invalid_credentials" not in str(e):
                sys.exit(str(e))
            print("That email and password don't match a login.")
            if os.environ.get("FLASHCARDS_PASSWORD"):
                break
    if not client:
        sys.exit("Not set up. Nothing was saved.")
    if not os.environ.get("FLASHCARDS_PASSWORD"):
        remember(email, secret)
    # Kept outside the project, so moving or deleting that folder doesn't stop the backups.
    HOME.mkdir(parents=True, exist_ok=True)
    here = Path(__file__).resolve()
    if here.parent != HOME.resolve():
        shutil.copy(here, HOME / "backup.py")
        for f in (here.parent.parent / "database").glob("*.sql"):
            shutil.copy(f, HOME / f.name)
    (HOME / "config.json").write_text(json.dumps({"url": url, "key": key, "email": email, "folder": str(folder)}, indent=1))
    print("Signed in. Making the first backup...", flush=True)
    back_up(client, folder)
    if schedule:
        AGENT.parent.mkdir(parents=True, exist_ok=True)
        AGENT.write_bytes(plistlib.dumps({
            "Label": JOB, "ProgramArguments": ["/usr/bin/python3", str(HOME / "backup.py"), "run"],
            "RunAtLoad": True, "StartInterval": 4 * 3600, "ProcessType": "Background",
            "StandardOutPath": str(HOME / "log.txt"), "StandardErrorPath": str(HOME / "log.txt")}))
        me = f"gui/{os.getuid()}"
        subprocess.run(["/bin/launchctl", "bootout", f"{me}/{JOB}"], capture_output=True)
        r = subprocess.run(["/bin/launchctl", "bootstrap", me, str(AGENT)], capture_output=True, text=True)
        if r.returncode:
            sys.exit(f"The backup worked, but scheduling the next ones didn't: {r.stderr.strip()}")
        print("Scheduled: once a day, whenever this Mac is on.")
    print(f"Backups are in {folder}")


def restore(path, sure=False):
    tables, c = read(path), config()
    check(tables)
    folder, client = Path(c["folder"]), client_from(c)
    try:
        client.call("GET", "/rest/v1/restore_staging?select=kind&limit=1")
    except RuntimeError as e:
        raise RuntimeError(f"Run restore.sql in Supabase's SQL Editor first, then try again. ({e})") from None
    now = client.rows("cards")
    print(f"This replaces the {len(now):,} cards in the app, and their history, with the {len(tables['cards']):,} in {Path(path).name}.")
    if not sure and input("Type restore to go ahead: ").strip().lower() != "restore":
        sys.exit("Nothing was changed.")
    if now:
        back_up(client, folder, f"before-restore-{datetime.now():%H%M%S}")
    there = {m["filename"]: (m["sha1"], m["path"].split("/")[0]) for m in client.rows("media")}
    todo = [m for m in tables["media"] if there.get(m["filename"]) != (m["sha1"], client.user)]

    def upload(m):
        body = (folder / "files" / stored_name(m)).read_bytes()
        client.call("POST", f"/storage/v1/object/{BUCKET}/{client.user}/{urllib.parse.quote(stored_name(m))}", body,
                    headers={"Content-Type": mimetypes.guess_type(m["filename"])[0] or "application/octet-stream", "x-upsert": "true"})
    with ThreadPoolExecutor(8) as pool:
        list(pool.map(upload, todo))
    rid = str(uuid.uuid4())
    for kind, items in tables.items():
        for i in range(0, len(items), CHUNK):
            client.call("POST", "/rest/v1/restore_staging", [{"restore_id": rid, "kind": kind, "row": r} for r in items[i:i + CHUNK]],
                        headers={"Prefer": "return=minimal"})
    result = client.call("POST", "/rest/v1/rpc/finish_restore", {"p_restore": rid, "p_expected": {k: len(v) for k, v in tables.items() if v}})
    wrong = [k for k, n in result.items() if n != len(tables[k])]
    if wrong:
        sys.exit(f"CHECK FAILED: {wrong} {result}")
    print("Restored and checked:", ", ".join(f"{n:,} {k}" for k, n in result.items()))


def status():
    folder = Path(config()["folder"])
    for p in sorted(folder.glob("flashcards-*.json.gz")):
        print(f"{p.name}  {p.stat().st_size / 1e6:.1f} MB")
    print("Last backup:", latest(folder) or "none yet")


def uninstall():
    subprocess.run(["/bin/launchctl", "bootout", f"gui/{os.getuid()}/{JOB}"], capture_output=True)
    if AGENT.exists():
        AGENT.unlink()
    subprocess.run(["/usr/bin/security", "delete-generic-password", "-s", JOB], capture_output=True)
    print("The daily backup is off. The backups you have are still in", config()["folder"])


def project_settings():
    env = Path(__file__).resolve().parent.parent / "web/.env.local"
    found = dict(re.findall(r"^VITE_SUPABASE_(URL|KEY)=(.+)$", env.read_text(), re.M)) if env.exists() else {}
    if not found and (HOME / "config.json").exists():
        found = {"URL": config()["url"], "KEY": config()["key"]}
    return os.environ.get("SUPABASE_URL") or found.get("URL") or input("Supabase project URL: ").strip(), \
        os.environ.get("SUPABASE_KEY") or found.get("KEY") or input("Publishable key: ").strip()


def main():
    what, rest = (sys.argv[1] if len(sys.argv) > 1 else ""), sys.argv[2:]
    try:
        if what == "setup":
            setup(*project_settings(), Path(os.environ.get("FLASHCARDS_BACKUP_DIR") or Path.home() / "Flashcards Backups"), "--no-schedule" not in rest)
        elif what == "run":
            run("--now" in rest)
        elif what == "status":
            status()
        elif what == "restore" and rest:
            restore(rest[0], "--yes" in rest)
        elif what == "uninstall":
            uninstall()
        else:
            print(__doc__)
    except (KeyboardInterrupt, EOFError):
        sys.exit("\nStopped.")
    except RuntimeError as e:
        sys.exit(str(e))


if __name__ == "__main__":
    main()
