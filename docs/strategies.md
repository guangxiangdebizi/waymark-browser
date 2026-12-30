# Ready-made strategies: collect without building anything

[简体中文](strategies.zh-CN.md)

Waymark ships five things one often wants to know from the web. You pick one, paste a few links or words, and say how
often to look. There is no script to write, no account to sign in with, and nothing to install.

**Console → Automations.** Each card has a button, **Set up…**. Fill in the form and press **Start**.

| Strategy | You give | It tells you |
|---|---|---|
| **Hot lists** (`watch.hot-lists`) | which lists, and words that matter to you | what is new on them, and which of it has your words |
| **Accounts and posts** (`watch.accounts`) | links, one on each line: profiles, channels, tags, subreddits, blogs, single posts | who has something new, and which work does far better than that account usually does |
| **What is new about a word** (`watch.words`) | words, and where to look | what was published since the last time, the most viewed first |
| **Prices** (`watch.prices`) | links of products | what costs more or less, and what is out of stock |
| **Changes on pages** (`watch.pages`) | links of pages, and one heading if you want only that part | which sentence became which, and under which heading |

Or ask the AI you work with: "tell me every morning what is new about …". It finds these by itself, through
MCP or the command line (below).

**The first look only notes what is there**, so that nothing old is told as news; hot lists with words show at once which
topics have one. From the second look on you get what changed. A result is one sentence, one short table, a list of what
could not be read with the reason, and everything else folded below. **Export all** gives the whole as a table file: one
row for each thing that was read, with what is new and why it is related, and times by the reader’s clock.

- **Hot lists**: with words, a column names the one that was found, and says so when only the description has it.
  The CLI shows when each list was checked and whether it was read, empty or unavailable. A topic on several lists counts
  once. The terminal shows up to 20 selected topics. In `--json`, `topics.shown` counts the topics in that JSON preview.
  When there are no new entries, the receipt gives the previous reading time for each compared list. Use
  `waymark recipes data --kind lists` for saved readings, newest first, or add `--out lists.csv` for all saved rows.
- **Prices**: a link you copy after choosing a colour or a size gets that one. A link that names none gets the lowest
  price, shown as "from" where others cost more. The percentage decides when you get a message: with 5 percent a fall of
  1 percent is in the table and sends none, and five of them send one, as it is measured from the price you were told
  last. Running out of stock and coming back always counts. Where only some sizes are left, their number is there.
  A few shops give search engines another price than their page shows: that is said beside it, and the page is right.
  Some shops show visitors from abroad another currency; Waymark asks through other exits until it gets the one it had before.
- **What is new about a word**: sites fill their answers with what is merely near. What has none of your words in title or
  description comes last, and the sentence says how many. The first look puts the last thirty days first.
- **Accounts and posts**: when nothing is new, a table says what each account published last. Of a YouTube channel the videos, Shorts and streams are read, and Shorts are held against
  Shorts. "Gain per hour" goes by the times at which a post was read, or by when it came out if it was
  read once. Less than twenty minutes say nothing, so the cell stays empty.
- **Changes on pages**: the part you ask for is the one under that heading, not the line in the table of contents. The
  first look shows the text it will watch, so you can see that it is the right one.
- **Dates** say no more than the site did: "3 years ago" is shown as 2023, and a date of another year has its year.

**How often**: daily at a time, every few hours, or just this once. A strategy with a time is an ordinary schedule: it is
on the Schedules page, can be paused there, and **Edit** opens the same form again.

**Tell me when there is something** sends the finding to the chat you have set up ([notifications](notifications.md)):
only when there is one, never "nothing new".

`waymark recipes schedule`, `waymark schedules list` and `waymark schedules restore` report the watch rule, time zone
and alert preference. In JSON, `tell` is the preference and `alerts.status` describes the setup. `configured` lists the
channel names. Delivery still depends on the channel. `unconfigured` means there are no destinations, `disabled` means
alerts for findings are off, and `paused` means the schedule is off. `denied` and `unknown` mean the CLI could not
verify the settings. Manual runs show `manual` and do not send scheduled alerts. A new watch also names the command that
begins its first reading now (`firstRunCommand`).

When a run finds nothing new, it says which reading it was compared with and gives the command for all readings
(`comparedWith` and `dataCommand` in `--json`): `run` tells what changed, `waymark recipes data` what is there.

**Price notifications**: `when=any` (default), `cheaper` (drops only), or `restock` (back in stock). With `below=80`, a first price under 80 or a fall below 80 sends a message. It takes a price above 80 to rearm. This replaces percentage and direction alerts, not stock alerts. Leave `below` empty or at 0 to turn it off. Every observation stays in the table.

Set `uiTimezone` to an IANA name such as `Asia/Shanghai` for manual reports, messages, `recipes data`, file times and new schedules. An empty value uses the Waymark computer. Each person can choose another clock under **Settings → General → The times you see**: it is kept in that browser and covers its pages, the files exported there and the schedules made there. Existing schedules keep their own clock. JSON keeps UTC; the site still sees the account’s device time.

For Douyin music links, **Accounts and posts** shows the works on the page, track use count and its change. Single works also show matching comments if the page provides them. `pages` (default 1) asks cursor-enabled lists to load more by scrolling. No request is replayed. A stalled or repeated cursor gives a partial result; an absent count stays unknown.

Douyin and Toutiao city lists are not offered: signed-out requests returned the national list regardless of the requested city.

**Posts about it** (`posts=true`) searches the titles of topics matching your words on the same public sites as `watch.words`. Set `topics` to change the default of five topics (20 searches across four sites). The table links to the topic and the post separately, with author, date, views and comment count when shown. It does not fetch individual comments. Numeric qualifiers and most of the title words must agree, so paraphrases can be missed.

## What can be read

| Site | Hot list | Accounts, tags | Single posts | Words | Prices |
|---|---|---|---|---|---|
| Douyin | ✓ | ✓ | ✓ | – | – |
| Bilibili | ✓ | ✓ | ✓ | ✓ | – |
| Weibo, Kuaishou, Zhihu, Baidu, Toutiao, Tieba, Hupu | ✓ | – | – | – | – |
| News: Tencent, NetEase, Sina, The Paper; Google Trends (US) | ✓ | – | – | – | – |
| Business: Wallstreetcn, 10jqka (shares people look at) | ✓ | – | – | – | – |
| Technology: SSPAI, Juejin, V2EX | ✓ | – | – | – | – |
| 36Kr Popularity (dated preview), CLS Telegraph and SAMR news (newest first) | ✓ | – | – | – | – |
| YouTube | – | ✓ | ✓ | ✓ | – |
| TikTok, Instagram, Threads | – | ✓ | ✓ | – | – |
| Reddit | ✓ | ✓ (subreddits) | ✓ | – | – |
| Hacker News | ✓ | – | ✓ | ✓ | – |
| GitHub | ✓ | – | ✓ (repositories) | – | – |
| Telegram (public channels) | – | ✓ | ✓ | – | – |
| Google News | – | – | – | ✓ (last 7 days) | – |
| Any site with an RSS or Atom feed | – | ✓ | – | – | – |
| Amazon, and any shop that states its price for search engines | – | – | – | – | ✓ |
| Any page | text: **Changes on pages** | | | | |

CLS Telegraph and SAMR news use the page's chronological position, not a popularity score. For a finance ranking choose Wallstreetcn. On 2026-12-27 the Xiaohongshu Explore feed had no dated ranking, X required sign-in, and YouTube US Trending showed Home. Choose Kuaishou, Reddit or Bilibili respectively for different public lists. Waymark never substitutes one for another.

It is what the site shows to a visitor without an account. Numbers a site does not show there (views on Douyin, for
example) are missing and never 0. X and Xiaohongshu show next to nothing without a
sign-in and are not here. Each
route says when it was last read and from which countries (`lastVerified`, `verifiedAs` in the
[site packs](plaza.md#site-packs)).

## How it reads, and why your accounts are safe

- **Visitors of its own.** Pages are opened by the accounts `collect-1`, `collect-2` and so on, which Waymark makes when it
  needs them. They keep no sign-ins and are another device each time they come from another address. Your own accounts are
  never used and never change.
- **Exits.** With a [public list](proxy.md#lists-that-anybody-can-read) in the proxy pool the visitors use only that. Without one
  they use the pool you have, and without a pool the line of this computer.
- **A refusal is no answer yet.** Many exits are refused whatever they ask for. So the same page is tried through others,
  up to eight different ones, before the result says that it could not be read, and a page counts as gone only when two
  agree. Which exits and countries a site let in is remembered, and those come first the next time.
- **Gently.** Through one exit there is only one visitor at a site at a time, with pauses like a person's between two
  pages, and an exit that was refused stays away from that site for hours. A captcha is tried on this
  computer first (ddddocr, on by default); where that does not pass, the next visitor goes on, and nobody is called.
- **At most three browsers read at the same time**, fewer while the computer is short of memory.

Settings → Tabs and memory has the number of browsers and of exits to try (`collecting.atOnce`, `collecting.tries`).

## What is kept

Everything, in `data/collected/` ([local data](local-data.md)): the numbers of every reading, so that growth can be
computed later, and the answers of the sites as they came (`raw/`, packed). The answers can be deleted after some days
(Settings → Storage and sync, `collecting.keepRawDays`); the readings stay.

## From the command line and for agents

```bash
waymark recipes run watch.prices --input 'links=https://www.amazon.com/dp/B07JM42QDX'
waymark recipes schedule watch.accounts --input 'links=https://www.youtube.com/@NASA' --every 6h
waymark recipes show watch.prices                    # what to fill in, and an example
waymark recipes runs --run <run> --out prices.csv    # all of a result as a file: xlsx, csv, json, md
waymark recipes data --site youtube.com --since 2026-12-20   # what was read up to now, of all strategies
waymark recipes data --kind lists --text rail --text metro --out hot.csv   # of the hot lists, what has one of the words
```

A list takes its entries with commas between them (`--input 'sites=youtube.com,bilibili.com'`), one on each line, or as
JSON. In a list of links a comma parts two links only where a space or the next `http` follows it, because an address may
have a comma of its own.

From another computer the inputs go in as a file, so that no shell on the way has to carry quotation marks:

```bash
echo '{"words": "rail, metro", "sites": ["youtube.com"]}' | ssh my-pc "waymark recipes run watch.words --inputs -"
```

An agent finds them with `plugins {"action": "plaza_search"}`, runs one with
`schedules {"action": "run", "plan": {"recipe": {"id": "watch.prices", "inputs": {…}}}}`, and looks through what was read
with `schedules {"action": "collected", "sites": […], "plan": {"kind": "lists", "text": "…", "since": "…"}}`; with
`"format": "csv"` it gets a file.

A route can set `pageMs` for a slow application. The reader waits for outstanding site requests and, on a timed response route, for the expected answer even after load. It stops as soon as the list settles, on refusal, or at the run deadline.

For a combined report, run `waymark recipes data --since 2026-12-20 --out overview.xlsx` without `--kind`. When the result spans several kinds, Excel and Markdown include the observation count and last reading by kind and site. The detailed rows stay in the main table. Repeated observations count separately.

## Adding a site or a strategy

Nothing of this is code. A site is a [site pack](plaza.md#site-packs): which addresses belong to it, which page to open,
where the rows are and how to read each field. As soon as a pack has a purpose (`hot.list`, `creator.works`, `topic.works`,
`work`, `search.works`, `product.offer`, `page.text`), every strategy that reads this purpose can use the site.

A strategy is a [recipe](recipes.md) of one step:

```json
{ "kind": "collect", "view": "works", "purposes": ["creator.works", "topic.works", "work"],
  "links": "{{inputs.links}}", "times": "{{inputs.times}}", "tell": "{{inputs.tell}}" }
```

| Key | Meaning |
|---|---|
| `purposes` | What it reads of a site, in the order in which a link is matched to them |
| `links`, `sites`, `words` | What to look at: links one on each line, sites by name, words separated by commas |
| `view` | How the finding is made: `lists`, `works`, `found`, `offers`, `pages` (`src/ecosystem/collect/views.ts`) |
| `times`, `percent`, `heading` | What counts as a finding |
| `tell` | Whether the finding is sent as a message |

Put the package in a plaza folder, and it is on the Automations page beside the five.
