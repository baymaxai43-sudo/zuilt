# Product flow: one chat

Since 2026-12-29 ZUILT is a single chat. The member says what they want; the assistant does the work
and reports back in the same thread. There are no separate pages for CVs, campaigns,
opportunities, applications or activity. This page describes what a member sees and where the old
pages' jobs went.

## What the member sees

**Sidebar** (left on desktop, a drawer from the ☰ button on phones and tablets):

- **New chat** — an empty chat.
- **Recent chats** — the member's own chats, newest first. Each chat is one search (campaign = chat).
  A green dot means its search is running (or a reply is being written), a grey dot means it is
  paused. Tap one to reopen it; the ⋯ menu renames or deletes it (deleting pauses its search).
- **Settings** — workspace settings (name, members, emails and daily limit, assistant memory) and **Integrations** (Gmail).
- **Billing** — plan status (early access: nothing is charged).
- Workspace switcher, the signed-in email and Sign out.

On phones the top bar has the menu button (recent chats, settings) and a **New chat** button beside
it.

**An empty chat** shows one heading, one line of explanation, four starter prompts (one click sends
them) and the composer.

**The composer** is a roomy box: Enter sends, Shift+Enter adds a line, the round button sends; while
a reply is being written it becomes **Stop**. The paperclip attaches a CV (PDF or Word, up to
10 MB); a file can also be dropped anywhere on the chat.

**Attaching a CV** shows the file name as the member's message and one status line: "Uploading your
CV…", "Checking the file…", "Reading your CV…". What the CV says goes into the profile straight
away — there is no review or confirm step. The chat then says "Attached my CV “file.pdf”." and
ZUILT replies with a short profile summary (skills, roles, years, location, search keywords) and a
2–3 bullet search plan. Where to search: what the member said in the chat wins, otherwise the CV's
city; if neither is known ZUILT asks once. If the CV cannot be read (e.g. a scanned image), it is
still stored and the chat says why and asks for the key details instead.

**Signing up** is one step after the account: set up a workspace, then straight into the chat (the
separate CV step is gone).

**A reply** appears in three steps, with nothing else on screen:

1. Immediately after sending, one quiet status line: "Reading your profile…", then "Thinking…" (or
   what it is looking up, e.g. "Your campaigns…").
2. The reply text streams in, replacing the status line.
3. If the assistant wants to change something (create a campaign, draft, etc.) and the campaign is
   not on Autopilot, a small card with **Confirm** / **Not now** appears under the reply. Confirm
   shows "Working…" at once; afterwards the card shrinks to one line saying what happened.

Not shown any more: work-plan and progress cards, "See all activity", context/check lists,
clarification cards, suggestion review rows, memory chips, tool chips, "based on N records" notes,
"statements left out" notes. The data behind them is still stored.

**Reloading or leaving mid-reply** does not stop the reply: it finishes on the server. Reopening the
chat shows "Still writing the reply…" and the reply appears when it is saved. Only **Stop** cancels.

**If a chat cannot be read** in time on the server, the page still opens and the browser loads it,
with a "Try again" button — never an error page.

## One chat = one search (phase 3)

1. The member says what they want: "find me remote React jobs".
2. The assistant sets up that chat's search straight away (no confirm card) and says so in a line:
   "Set up the search “Remote React roles”: React Developer (remote). I'm searching now and will
   report back here." Where to search: what they said wins, otherwise their CV's city; if neither is
   known it asks once.
3. When the search finishes, a short report appears in the same chat ("Found 4 new openings. Best
   matches: …").
4. Tweaks go in the same chat ("only fintech", "Abuja instead", "search again", "pause", "resume").
   A different search is a new chat.

## Find and email (phase 4)

1. After each search (and about once a day after that), ZUILT looks at jobs, gigs and local
   businesses near the member (chat location wins, else the CV's city) and keeps the public
   contact email each company shows on its own pages. Nothing is guessed.
2. For each company, best fit first, it writes a tailored email from the CV and the company's page.
3. With Gmail connected the emails go out from the member's address (on Autopilot) or wait for
   approval. Without Gmail they are drafted and the chat asks the member to connect Gmail.
4. One report in the chat: "Found 4 new openings… Sending 3 emails from your Gmail now: 2 roles and
   1 local business." Asking "what did you send today?" gets "Sent 8 emails today: 5 roles and 3
   local businesses."

Always: at most 20 emails a day (the owner changes this in **Settings → Emails**, 1–100), one email
per company, never the same person twice, an opt-out line under every email, everything audited.

## Autopilot and manual approval (phase 5)

- **Autopilot is the default** for every new search: ZUILT sends the emails it writes, inside the
  limits above.
- **Settings → Emails → manual approval** (owners and admins): while it is on, each email appears in
  the chat under the search report as a card with the draft and **Approve** / **Edit** / **Not
  now**. Approve sends it once from Gmail; Edit lets the member change the text, then sends the
  edited version; Not now skips it (nothing is sent).
- Turning manual approval off returns each search to its own mode (Autopilot unless the member chose
  Ask first for it). Emails queued but not yet sent when it is turned on wait for a person.

## Removed pages and where their jobs went

| Old page                       | Old URL now goes to          | Where the job happens now                                            |
| ------------------------------ | ---------------------------- | -------------------------------------------------------------------- |
| Overview                       | `/app/agent`                 | The chat is the home page.                                           |
| CV Library (and Profile)       | `/app/agent`                 | In the chat: attach a CV with the paperclip or drop it on the chat.  |
| Campaigns (list, new, detail)  | `/app/agent`                 | Say what you want in a chat; that chat's campaign is set up at once. |
| Opportunities                  | `/app/agent`                 | Ask in the chat ("find …"); results are reported in the chat.        |
| Applications (list, detail)    | `/app/agent`                 | Drafts and approvals are handled through the chat.                   |
| Activity                       | `/app/agent`                 | Background work reports in the chat; there is no separate feed.      |
| Integrations (nav placeholder) | `/app/settings/integrations` | Settings → Integrations (Gmail).                                     |

The tables, services and API routes behind these pages are unchanged, so the assistant's tools and
the background worker keep using them.

## Speed targets

- First visible text after sending: a status line within ~1 s of the server receiving the message,
  first reply words in a few seconds (lowered model thinking, opening reads in parallel, the thread
  summary written after the reply instead of before).
- First paint of a page: the new-chat page reads nothing but the signed-in user; the recent-chats
  list loads after paint; the API trusts a verified sign-in token for a minute instead of asking the
  auth server on every call; the backend is woken by any page load and by a 10-minute health ping.
