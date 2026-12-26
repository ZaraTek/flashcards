# Flashcards

A personal replacement for Anki: a web page (`web/`) on GitHub Pages, with a
private section of a Supabase project (`database/`, `server/`) and an importer for an existing Anki
collection (`importer/`).

**Done:** database, login, deck list, Anki import, review screen, daily limits and goals, organising decks,
quick add, stats and planning, daily backups.
**Not yet:** AI while reviewing.

## Set up

The flashcards live inside a Supabase project that another app already uses, in
their own `flashcards` schema and private `flashcards-media` bucket. Only one login
can use them; the other app's sign-ups and settings stay as they are.

Don't run `supabase link`, `db push` or `config push` from this folder: they could
change the other app's setup.

1. **Check space.** On the project's Usage page, have at least 200 MB of database
   and 300 MB of file storage free.
2. **Have a login with a password.** Your existing login in that project is fine. If
   you need a new one, add it under **Authentication > Users**, marked as confirmed.
   If the other app does something for each new user, it will do it for this one too.
3. **Create the tables.** Open `database/setup.sql`, copy it into the project's
   **SQL Editor**, replace `YOUR-LOGIN-EMAIL` with that login's email, and run it.
   If anything fails, nothing is changed. Then run `database/review.sql` the same
   way, and `database/update.sql` after it; they need no editing. Run `update.sql` again
   whenever it changes.
4. **Let the app reach them.** In the project's
   [Data API settings](https://supabase.com/dashboard/project/_/integrations/data_api/settings),
   **add** `flashcards` to **Exposed schemas**. Keep the ones already there, or the
   other app will stop working. Skip Supabase's suggested `GRANT ALL` commands; the
   script already gives the access needed.
5. **Point the app at the project.** Copy `web/.env.example` to `web/.env.local` and
   fill in the project URL and **publishable** key. Never use the secret key.
   To use the local test server instead, put its address in `web/.env.test.local` and
   run `npm run dev -- --mode test`.

6. **Let AI write cards** (optional). In **Edge Functions**, choose **Deploy a new function >
   Via Editor**, name it `flashcards-ai`, replace the sample code with
   `server/flashcards-ai.ts` and deploy. Do this again whenever that file changes. If it ends up with another name in its URL, put
   `VITE_AI_FUNCTION=that-name` in `web/.env.local`. Leave its JWT check on. Then open **AI settings**
   in the app and add a key from Claude, OpenAI, Gemini, OpenRouter, or any service with
   an OpenAI-style API.

7. **Publish the page.** In the GitHub repository, set Pages to deploy from GitHub Actions, and add
   the values from `web/.env.local` as repository **variables** with the same names. Every push to
   `main` runs the tests and publishes. On an iPhone, open the page in Safari and use
   **Share > Add to Home Screen**.

Deleting that login also deletes the flashcards.

### Removing it

Delete the `flashcards-media` bucket in the dashboard first, since the rules below
are what keep its files private. Take `flashcards` out of **Exposed schemas**, then
run this, which permanently deletes every card and review:

```sql
drop policy flashcards_owner on storage.objects;
drop policy flashcards_block_others on storage.objects;
drop schema flashcards cascade;
```

## Import from Anki

```bash
python3 -m venv .venv
.venv/bin/pip install -r importer/requirements.txt
.venv/bin/python importer/import_anki.py --dry-run
.venv/bin/python importer/import_anki.py
```

It asks for the project URL, publishable key, email and password. It works from a
snapshot, so Anki can stay open and your collection isn't changed. The replacement
happens in one step, so a failed run leaves the previous import intact.

Running it again **replaces everything that came from Anki, including reviews and
edits you made to those cards in this app**. Notes made in the app, and settings,
are kept.

If you've set up backups (below), it uses that login instead of asking. Before replacing
anything it saves a backup of the app and a copy of Anki's collection file. If you've done
reviews in the app on cards from Anki, it says how many would be lost and asks first.

## Backups

```bash
/usr/bin/python3 backup/backup.py setup
```

This asks for the flashcards login once, keeps the password in the Mac's Keychain, and saves a
copy of everything to `~/Flashcards Backups` each day the Mac is on. It keeps the last 30 days,
then the first of each month. If three days go by without a backup, the Mac shows a
notification. The tool itself lives in `~/Library/Application Support/Flashcards Backup`,
apart from this folder, with the database scripts a restore needs.

To put a backup back, run `restore.sql` in the SQL Editor (for a new project: `setup.sql`,
`review.sql` and `update.sql` first), then run this and pick a file:

```bash
cd ~/"Library/Application Support/Flashcards Backup"
/usr/bin/python3 backup.py status
/usr/bin/python3 backup.py restore ~/"Flashcards Backups/flashcards-2026-12-24.json.gz"
```

It replaces what's in the app, after saving a backup of that too. `backup.py uninstall` turns
the daily backup off. The AI key isn't in the backups.

## Reviewing

Tap a deck to study it and its subdecks. **More** has Edit and Suspend; to see
suspended cards, choose Suspended in Browse. Undo covers answers, edits and
suspending, until you leave the deck.

Turning a card plays the word but not its example sentences: **Play sentence** does that. Listening cards still
start with theirs, since it's the question.

On a keyboard: Space shows the answer, then means Good; 1-4 rate; U or Cmd+Z undoes;
R replays the audio; S plays the sentence; E edits; @ suspends.

Scheduling follows Anki's FSRS, including its learning steps and card order. Three
differences: a word missed four or more times since it was learned needs a second Good, 10 minutes after the
first, before it waits a day or more; Anki nudges due dates towards quieter days, while this picks a random
day from the same range; and review limits set in Anki aren't carried over.

**New deck** makes a deck, inside another if you like. **New card** writes a card with AI and saves it straight away, ahead of the deck's other new
cards.
If the word is already in that deck or its subdecks, it asks first: **Open it** or **Add anyway**. A word typed in
English for a Turkish card can only be checked once the card is written, so that one is saved and then
flagged, with **Remove** beside it.

**Speak**, under the word, fills in the card by voice: say the word, and anything you'd like in the note. The browser turns
speech into text (Chrome and Safari may send the sound to Google or Apple for that), then your AI service sorts it into word
and note and fixes what was misheard. Check it, then tap **Add card**. For ideas the words go in as heard, since notes on
ideas are never sent to the AI. If an iPhone won't listen when the app is opened from the Home Screen, use the microphone
on its keyboard, or open the page in Safari.

**Browse**, the second tab at the bottom, finds any word by its text, deck, tag or state (new, due,
learning, weak or suspended). Searching ignores capitals and formatting, and plain letters find Turkish
ones, so "dusuk" finds "düşük". Open a word to change its text and tags, or to see each of its cards
and past answers, and to suspend a card or bring it back.

**Select** picks several words, or all that match, to move, tag, suspend, reset to new, give a due date
or delete. Inside a deck, only the cards in that deck change; elsewhere, all of a word's cards do.
Tags and deleting always concern the whole word. The latest change can be undone, except for cards
studied or changed since. Deleting can't be undone, but past reviews stay in the stats.

The **Duplicates** filter lists words that appear more than once, side by side: within the deck you're
in, or anywhere from All words. Capitals and formatting don't count as different, but Turkish letters do.

**Tags**, in Browse, renames a tag on every word, merges it into another by giving it that one's name,
or removes it everywhere. Each can be undone.

Open a deck in Browse and tap **Settings** to change it:
- **Daily limits:** the most new cards to start and the most due cards to review each day. Reviews
  over the limit wait, and the longest overdue come first; cards still being learned aren't held
  back. A limit covers the deck's subdecks, and also holds when a subdeck is opened by itself
  (Anki ignores the parent's limit there).
- **Name and place:** rename the deck or move it inside another. Its subdecks go with it.
- **Archive:** hides the deck and its subdecks until you restore it. Archived decks are listed at
  the bottom of Browse.
- **Delete:** removes the deck, its subdecks and their cards for good. Reviews already done still
  count in the stats for all decks.

Another Anki import would keep all of this, and skip deleted decks.

**Stats**, the last tab, covers every review, including those imported from Anki: a heat map with a square
for each day, how much you remember, weak cards (missed on two or more days), daily goals, and
what's coming. The forecast plays out each card's schedule with the FSRS formulas, adjusted to
how much you've actually remembered in the last 90 days. It's an estimate.

## Tests

```bash
npm --prefix tests install
npm --prefix tests test
```

These run the real setup script in an embedded Postgres, beside a pretend other app. `tests/fake-supabase.js`
stands in for Supabase's web API; it doesn't prove Supabase itself behaves the same.

To compare the scheduler with Anki's own, using a temporary copy of your collection:

```bash
.venv/bin/python tests/anki_answers.py | node tests/compare-with-anki.js
.venv/bin/python tests/anki_answers.py --balanced | node tests/compare-with-anki.js --balanced
```

## Privacy

This code can be public. Never commit `.env` files, Anki files or audio (all in
`.gitignore`). Decks downloaded from AnkiWeb are licensed for
personal study only, so their content must stay in the private database.
