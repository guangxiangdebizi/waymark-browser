# Proxy routing

[中文](proxy.zh-CN.md)

By default Waymark follows the system proxy, as it always did. With proxy settings it decides per address: mainland and intranet sites direct, foreign sites through a local proxy, in the same window, side by side (issue #23).

## Settings

In the settings file (`APP/data/electron-settings.json` for the desktop app):

```json
{
  "proxy": {
    "default": "direct",
    "rules": [
      { "match": ["*.t.me", "*.telegram.org", "*.reddit.com", "*.instagram.com", "*.x.com"], "server": "http://127.0.0.1:7890" },
      { "match": ["*.corp.example", "*.linux.do"], "server": "direct" }
    ]
  }
}
```

| Key | Meaning |
|---|---|
| `proxy.rules` | Checked in order; the first rule whose `match` covers the address's host decides. `match` is one host pattern or a list. |
| `proxy.rules[].server` | `direct`, or a proxy: `http://host:port`, `https://host:port`, `socks5://host:port`, `socks4://host:port`, `http://user:password@host:port`. |
| `proxy.default` | Where addresses no rule matches go: `system` (the system proxy; the default), `direct`, or a proxy. |
| `profiles.<name>.proxy` | A profile's own proxy ([profiles.md](profiles.md)): every address of that profile goes there, rules included. |

Host patterns: `example.com` is that host only; `*.example.com` is `example.com` and every subdomain of it; `*` and `?` elsewhere are wildcards (`cdn?.example.com`); `*` alone is every host. Patterns are hosts only: no scheme, port or path.

### Which proxy an address takes

1. Loopback (`localhost`, `127.*`, `::1`: Waymark's own pages) is always direct.
2. The profile's own `proxy`, when the tab's profile has one.
3. The first matching rule.
4. `proxy.default`.
5. The system proxy.

Why there is no per-tab proxy parameter: Chromium sets proxies per browser session, not per tab, and a tab's session is also where its cookies are. A tab with its own proxy would need a session of its own, separate from the cookies of its profile, which is what profiles are for. So a proxy belongs to a profile, and rules by host cover the case of one task visiting sites that need different routes. For one account per exit, give each account a profile with its own `proxy`.

## What uses the proxy

Everything of the tab and its profile: page loads, the page's own requests, WebSockets, `download`, and `auth_status` probes, which go through the same browser session as the tabs (same proxy, cookies and TLS). Behind a proxy, WebRTC stays on the proxied path. Loopback stays direct.

## Proxies that ask for a user name

`http://user:password@host:port` (or `https://...`). Waymark answers the proxy's request for credentials itself, by host and port, for tabs and for its own requests; a proxy that keeps refusing the answer is not asked again for 30 s, so a wrong password fails the request instead of looping. Chromium does not support credentials for SOCKS proxies; such a setting is refused at startup.

The password is in the settings file in plain text. It is never written to the ledger, the app log, `profiles`, `tabs`, `status` or error messages: those show `http://user:***@host:port`.

Behind such a proxy, Waymark's own requests that carry no cookies (an `auth_status` comparison without cookies) go through a cookie-free twin of the profile's session, so the proxy can be answered without sending the profile's cookies; and they go without a `Referer` header, which Chromium refuses to resend after a proxy's sign-in request.

## When the proxy fails

A load that failed because of the proxy (`ERR_PROXY_CONNECTION_FAILED`, `ERR_TUNNEL_CONNECTION_FAILED`, `ERR_SOCKS_CONNECTION_FAILED`, ...) fails with `NAVIGATION_FAILED` as before, and the error also has `profile`, `proxy` (the proxy, without its password), `via` (`profile proxy`, `proxy.rules[N]`, `proxy.default`) and a `hint` saying the proxy failed, not necessarily the site.

## Rules and the system proxy

A rule list compiles to a PAC script. A PAC script cannot say "use the system proxy", so when rules fall back to `system` (no `proxy.default`), the desktop app asks the system proxy once at startup what it answers (for example `PROXY 127.0.0.1:7980`) and uses that answer for every address no rule matches. If the system proxy changes while Waymark runs (Clash switched off), restart Waymark, or set `proxy.default` explicitly. A system PAC that answers differently per address is reduced to its answer for `https://www.example.com/`. Without rules and without `proxy.default`, the system proxy is followed live, as before.

## The Chrome driver

With the Chrome driver (Playwright launching Chrome) proxies go in as Chrome switches (`--proxy-server`, `--proxy-pac-url`, `--no-proxy-server`), per profile. Two limits there: rules that fall back to the system proxy need `proxy.default`, and a proxy that asks for a user name is refused (Chrome would need Playwright's `httpCredentials`, which also answer every site that asks). Waymark's own requests there use Node's network without a proxy; an address that the settings send through a proxy is refused with `USAGE` instead of being fetched directly.
