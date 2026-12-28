# Sign-in status (auth_status)

"Am I still signed in?" is answered by the site, not by cookie names. GitHub, for example, keeps `logged_in=yes` for a
year while the real session (`user_session`) ends much sooner; an agent that reads cookie names says "signed in" when it
is not. `auth_status` asks each site once, in one call, and costs a few hundred tokens for several sites.

```bash
waymark auth                                   # sites with a recipe that have cookies, plus auth.sites
waymark auth github.com x.com
waymark auth https://intranet.example.com/me   # a site without a recipe: compared with and without cookies
waymark auth --offline --json                  # cookie metadata only; nothing is sent
waymark auth github.com --refresh --account    # ask again now; also show the account name
```

```
Session cookies restored at 11-30 16:55:40 from a snapshot 2h old (12 cookies).
SITE                  STATE       EXPIRES   HOW
github.com            logged in   in 13d    GET /settings/profile → 200
x.com                 logged out  -         GET /home → 302 /i/flow/login
intranet.example.com  unknown     session   no recipe (add one or pass a URL)
```

MCP: `auth_status { sites?, mode?: "probe" | "cookies", refresh?, account? }`. `sites` takes hosts (`github.com`) or
addresses (`https://intranet.example.com/me`), as a list or one string separated by commas or spaces, at most 20.
Left out, it checks the sites with a recipe that have cookies in the browser, and the sites in `auth.sites`.

```json
{ "checkedAt": "2026-11-30T09:02:11Z",
  "cookieRestore": { "restoredAt": "2026-11-30T08:55:40Z", "snapshotAge": "2h", "restored": 12 },
  "sites": [
    { "site": "github.com", "state": "logged_in", "confidence": "high", "method": "probe:recipe",
      "session": { "cookie": "user_session", "kind": "persistent", "expiresAt": "2026-12-14T08:00:00.000Z", "expiresIn": "13d", "serverExpiry": "unknown" },
      "evidence": "GET /settings/profile → 200" },
    { "site": "x.com", "state": "logged_out", "confidence": "high", "method": "probe:recipe", "evidence": "GET /home → 302 /i/flow/login" } ] }
```

- `state`: `logged_in`, `logged_out`, `unknown` (the answer did not say, the site timed out, or a bot check answered
  instead of the page), or `skipped` (`reason`: `human_takeover` while a person solves a challenge on that site,
  `waymark` for Waymark's own server).
- `method` and `confidence`:

  | method | what happens | confidence |
  | --- | --- | --- |
  | `probe:recipe` | one GET to the recipe's address with the site's cookies, no redirects followed, matched against the recipe | high; medium while the recipe is unverified (`"recipe": "unverified"`) |
  | `probe:compare` | a site without a recipe, given as an address: that page with and without cookies (up to 5 redirects each), compared: which one ends on a sign-in page, is refused, or shows a password field | medium or low |
  | `cookies` | `mode: "cookies"`, or no cookie to send: cookie metadata only, no request | low when a session cookie is there; medium when a recipe's session cookie is missing; high (recipe sites) when the browser has no cookie for the site at all |

- `session` (when signed in, or in `cookies` mode): for a recipe site, the name of its session cookie, whether it is
  persistent (`expiresAt`, `expiresIn`) or a browser-session cookie, and `serverExpiry: "unknown"`: a cookie's expiry is
  an upper bound, the server may end the session sooner. Other sites get counts only (`cookies`, `sessionLike`).
- `cookieRestore` comes once, on the first call after Waymark starts: when it put back the session cookies
  it keeps across restarts (`browser.persistSessionCookies`), from a snapshot how old, and how many. `snapshot: "none"`,
  `"stale"` (older than 30 days, not used) or `"disabled"` says why nothing came back.
- Answers are reused for 60 seconds; `refresh: true` asks again. Answers that were not `logged_in`/`logged_out` are not reused.

## What a probe does, and does not do

- **One GET, outside every tab.** Waymark sends the request itself, with the cookies the browser would send to that
  address (HttpOnly included) and the browser's user agent, like the download tool. No page runs, no tab opens or
  moves, nothing is clicked. At most 4 sites at a time, 8 seconds per site, and at most 256 KB of a body is read.
- **Cookies the site sets are kept.** `Set-Cookie` in the answer is written to the browser's cookie store, as if the
  browser had made the request. Sites that issue a new session id on every request would otherwise be signed out by
  the probe.
- **Never a cookie value.** Not in the result, the ledger or the logs. Cookie names appear only for the session
  cookies a recipe declares; some names carry a user id (`wordpress_logged_in_<hash>`), so other sites get counts.
  Evidence shows paths, never query strings.
- **The account name only on request.** `account: true` adds it where the recipe can read it (GitHub's
  `<meta name="user-login">`, the Google account list). It is never written to the ledger.
- **The ledger** gets one `auth.check` entry per call: each site's host, state and method, and the time taken. The
  `mcp.call` entry records how many sites were asked about, not which.
- **Refused while paused** (`PAUSED`), like every agent call.
- **Not through the browser's proxy.** As with downloads, the request goes from Waymark directly. A site the browser
  reaches only through a proxy configured in the browser or the system proxy settings times out here and is reported
  as `unknown` with `timed out after 8 s` (a VPN or a TUN-mode proxy that routes all traffic works).

## Recipes

Built in: `github.com`, `google.com` (myaccount.google.com), `x.com` (and twitter.com), `claude.ai`, all checked
against signed-in and signed-out profiles on 2026-12-01; and `bilibili.com`, `xiaohongshu.com`, `douyin.com`,
`zhihu.com`, `taobao.com`, `youtube.com`, `reddit.com`, `weibo.com` (and weibo.cn), written from the answers these sites are documented to give and marked `verified: false`
until they are checked with real accounts (see below). A recipe marked `verified: false` reports confidence
`medium`. Add or replace recipes in the settings file (`data/electron-settings.json`); a recipe there for a built-in
site replaces it, and counts as verified unless it says `"verified": false`. Invalid recipes are left out and listed
in `warnings`.

The built-in recipes are the `signIn` probes of the built-in site packs (`src/core/plaza/packs/<site>.json`). A newer
version of a site pack installed from the plaza corrects a probe without a Waymark release, and a rollback undoes it
([plaza.md](plaza.md#site-packs)).

```json
{
  "auth": {
    "sites": ["https://intranet.example.com/me"],
    "recipes": [
      { "site": "gitlab.example.com",
        "probe": { "url": "https://gitlab.example.com/-/profile", "loggedIn": { "status": 200 }, "loggedOut": { "redirectTo": "/users/sign_in" } },
        "sessionCookies": ["_gitlab_session"],
        "account": { "regex": "data-username=\"([^\"]+)\"" } }
    ]
  }
}
```

| field | meaning |
| --- | --- |
| `site` | host name; also covers its subdomains. `aliases`: other hosts of the same sign-in. |
| `probe.url` | the one address requested: a page only signed-in visitors get. Must be on `site` or an alias. |
| `probe.follow` | redirects to follow before matching (0 to 5, default 0). |
| `probe.loggedIn`, `probe.loggedOut` | a matcher or a list of them (any may match). In a matcher every field given must match: `status` (a code or a list), `redirectTo` (a 3xx whose Location starts with this path, or with this absolute address), `urlIncludes`, `bodyIncludes`, `bodyExcludes`, `bodyMatches` (a case-insensitive regex). |
| `sessionCookies` | names of the cookies that carry the session (names only ever appear in results). |
| `account` | `meta` (the `name` of a `<meta>` whose `content` is the account name) or `regex` (one capture group). |
| `verified` | `false` until checked against real accounts. |

### Adding a recipe for another site

Find a page or API call that only a signed-in visitor gets, open it in a Waymark tab signed in and signed out, and
note what differs: the status, a redirect to a sign-in page, or a field in the JSON. For example, Weibo's mobile site
answers `https://m.weibo.cn/api/config` with `"login":true` or `"login":false` (the built-in `weibo.com` recipe reads
the same call; a recipe of your own for `weibo.cn` takes its place):

```json
{
  "auth": {
    "recipes": [
      { "site": "weibo.cn",
        "probe": { "url": "https://m.weibo.cn/api/config",
                   "loggedIn": { "status": 200, "bodyMatches": "\"login\"\\s*:\\s*true" },
                   "loggedOut": { "bodyMatches": "\"login\"\\s*:\\s*false" } },
        "sessionCookies": ["SUB"],
        "verified": false }
    ]
  }
}
```

Then run `waymark auth weibo.cn --refresh --json` signed in and signed out (step 1 and 2 below). `bodyMatches` is a
regular expression inside a JSON string, so `\s` is written `\\s` and a quote `\"`. A recipe that matches neither
answer reports `unknown` with the request it made (`GET /api/config → 200 (matches neither ...)`), which shows what to
change. Leave `verified` out (or set it to `true`) once both checks pass.

Both matchers matching, or neither, gives `unknown` with a note to check the recipe.

The first `auth_status` after a start has `cookieRestore`: how many session cookies came back, and `rejectedCount` with
`rejected` (domain, path, name and reason, never a value) when the browser refused some, for example `SameSite=None`
without `Secure`. While some are refused, every call reports it, and the snapshot keeps the refused cookies instead of
dropping them at the next save, for at most 30 days.

### Verifying a recipe

For each built-in site, with a real account in Waymark:

1. Signed in: `waymark auth SITE --refresh --account --json` should say `logged_in`, with the evidence you expect and
   the right account name where the recipe reads one.
2. Sign out in a Waymark tab; `waymark auth SITE --refresh` should now say `logged_out`.
3. GitHub only: delete `user_session` but keep `logged_in`; the result must be `logged_out`.
4. Check that a tab of the site is still signed in after a probe (sites that rotate their session id).
5. Then set `"verified": true` (or copy the recipe to `auth.recipes` with what you changed).

What to look for per site:

- **github.com**: `GET /settings/profile` is 200 signed in, 302 to `/login` signed out; `<meta name="user-login">` has
  the login.
- **google.com**: `GET https://myaccount.google.com/` is 200 signed in, 302 to `/intro` signed out.
  (`accounts.google.com/ListAccounts` answers 400 to a plain GET, signed in or not.)
- **x.com**: `GET /home`, 200 signed in; signed out it answers 307 to the front page (older answers: `/i/flow/login`,
  `/login`).
- **claude.ai**: `GET /api/organizations`, 200 signed in, 401 or 403 signed out. A Cloudflare challenge is detected and
  reported as `unknown (bot check)`, never as signed out.

Not yet checked (`verified: false`); what each recipe expects, so a check knows what to compare:

- **bilibili.com**: `GET https://api.bilibili.com/x/web-interface/nav`, the call the site's navigation bar makes. Signed
  in: `"isLogin":true` with the name in `uname`. When signed out, the API returns a Chinese message meaning “Account not signed in” in this response, `{"code":-101,"message":"账号未登录","data":{"isLogin":false,...}}`.
  Session cookie `SESSDATA`. A 412 (rate limit) is `unknown`.
- **xiaohongshu.com**: `GET https://edith.xiaohongshu.com/api/sns/web/v2/user/me`. It answers visitors too, so the
  recipe reads `data.guest`: `false` signed in (name in `nickname`), `true` signed out, or `code: -101`. `web_session`
  is handed to visitors as well, so no session cookie is listed and `--offline` says `unknown`. Accounts that sign in
  on rednote.com (outside mainland China) have their cookies there, not on xiaohongshu.com; add a recipe for
  `rednote.com` if that is yours.
- **douyin.com**: `GET https://creator.douyin.com/web/api/media/user/info/`. Signed in: a `user` object with
  `nickname`. Signed out: no `user` (or `"user":null`) and a non-zero `status_code`, or 401. Session cookies
  `sessionid`, `sessionid_ss`. Check that a never-used creator centre still answers with `user` when signed in.
- **zhihu.com**: `GET https://www.zhihu.com/api/v4/me`. Signed in: 200 with `url_token` and `name`. Signed out: 401.
  Session cookie `z_c0`. A 403 (Zhihu's request signing or risk control) is `unknown`, never signed out.
- **taobao.com**: `GET https://i.taobao.com/my_taobao.htm` (My Taobao). Signed in: 200. Signed out: a redirect to
  `https://login.taobao.com/` (`member/login.jhtml` or `havanaone/login/...`). Session cookie `unb`; `cna`, `_m_h5_tk`
  and similar are set for every visitor. A redirect anywhere else (a newer My Taobao address, a security check) is
  `unknown` and shows where it went.
- **youtube.com**: `GET https://www.youtube.com/account`. Signed in: 200. Signed out: a redirect to
  `https://accounts.google.com/` (ServiceLogin). Session cookies `__Secure-3PSID`, `SID`, `LOGIN_INFO`.
- **reddit.com**: `GET https://www.reddit.com/api/me.json`. Signed in: 200 with an account object (`"kind": "t2"`) and
  the name in `name`. Signed out: 200 with `{}`. Session cookies `reddit_session`, `token_v2`. A 403 (Reddit refusing
  the client) is `unknown`, never signed out.
- **weibo.com**: `GET https://m.weibo.cn/api/config`. Signed in: `"login":true`; signed out: `"login":false`. Session
  cookie `SUB`. An owner's recipe for `weibo.cn` is used before this one.
