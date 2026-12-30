# Saved sign-ins

[简体中文](protected-login.zh-CN.md)

Sign in to a website once, on its own page. Waymark keeps the account and password, encrypted, and signs in again when a task needs it. Nobody is asked, unless you want to be.

## What you do

1. Sign in on the page as usual, in a Waymark window or from your phone. There is nothing to press afterwards.
2. Later an AI meets the sign-in page of that site in the same profile, and signs in.
3. **Console → Accounts → Sign-ins** (**Settings → Saved sign-ins** has the switches; also **More → Saved sign-ins** in the desktop window) lists each site, the masked account, when it was last used and by which task. Pause or delete one there. With several accounts for a site, the one you signed in with last is used; **Use this one** picks another. **Correct the name** is for an account that was saved under a wrong one, as up to 0.41.0 when a site asked for a mailed code on the same page.

| Setting | Default | Meaning |
|---|---|---|
| Save sign-ins automatically | on | Keeps a sign-in that worked |
| Let AI use saved sign-ins | on | Off: nothing is saved or used, and what is saved stays |
| Before each use | sign in without asking | **Ask me first**: the task stops until you say yes on the console, your phone or the desktop. No answer means that it does not sign in; the rest of the task goes on |

The same from a terminal of your own. An agent's shell is refused when it tries to change them:

```text
waymark passwords
waymark passwords --approval ask
waymark passwords --auto-save off
waymark passwords --list
waymark passwords --rename ID     # asks for the whole account name
waymark passwords --remove ID
```

## What is kept

- A sign-in that worked: the form is gone, and the site has set a new session cookie or stored a new session. It does not matter who typed it. A wrong password, a sign-up, a form that sets a new password and a one-time code are never kept.
- If the site then asks for a code, the sign-in is kept once you have entered the code. The account is the one that stood beside the password when you sent it; the code never takes its place.
- The password is the one that was typed. Some sites replace it on the page with a hash before they send it; that hash is not kept.
- A changed password replaces the old one when it has worked.
- One entry belongs to one profile and one exact origin. `https://example.com` and `https://login.example.com` are two. The Chrome, Edge and Electron engines of a profile share it.
- Anonymous profiles keep nothing. Deleting a profile for good deletes its sign-ins; as long as it is in the trash they stay.

## How an AI signs in

A snapshot marks the button: `[saved sign-in: click to sign in]`. The agent clicks it by `ref`, as any other button. Waymark types the account and password into the page's own fields, at the pace of the profile's person, and presses the button; the page sends its own form. So forms that run on scripts, addresses with a query, proxies, two-step forms and servers without a window work like any page. The reply says how it ended:

| `signIn.outcome` | Meaning |
|---|---|
| `signed_in` | Signed in |
| `needs_code` | The site wants a code or a captcha. That stays with the person |
| `refused` | The site did not take it. It is not used again until you sign in with it yourself, or press **Use again** |
| `not_sent` | The page sent nothing and still shows the form: it wants something first, such as a box to be ticked. The sign-in is offered again at once |
| `unknown` | The page does not show whether it worked. This tab leaves it alone for ten minutes |

There is one attempt, never an automatic second one, and never a second account in its place. A page with a guest view stays as it is: a sign-in field alone starts nothing. A sign-in gives no right to post or pay; those steps are judged as before.

## What an AI cannot see

- Accounts and passwords are in no snapshot, reply, error or ledger entry. The ledger has one line for each use, `signin.use`: profile, site, masked account, outcome.
- An agent's script may not run in a page where a saved sign-in was typed, nor in another tab of that site from the same time, until that page has been reloaded (`ACTION_DENIED`). In the same way, a page in which an agent's script has run gets no saved sign-in before a reload: the script could have left a listener behind.
- After a refusal the fields are emptied.
- If the site shows the password, or sends it back as text, the reply to the agent has `[password hidden]` in its place.
- Fields are filled only if they are visible, in the top frame, on HTTPS and on the exact origin. All of it is checked again right before typing.
- Waymark listens for a typed sign-in from an isolated world of the page, which the page's own scripts cannot see.

Not covered:

- The website receives the sign-in, as always, and can show an account name after it. An agent sees what the page shows then.
- An agent may use the session after signing in. That is what the sign-in is for. Set **Ask me first**, or pause an account, where that is too much.
- A program that runs as the same user of this computer, with a debugger or a shell of its own, is not kept out ([secret store](secret-store.md#limits)).

## Limits

- Firefox and Camoufox use saved sign-ins and do not save new ones.
- Sign-in forms inside a frame, QR codes and passkeys are left to the person. While a page waits for a passkey, each reply about it has `passkey` with a note: the question stands in a window of the system on the computer itself, so the agent goes on another way or hands over. In Chrome, Edge, Chromium and the desktop window; a page cannot tell that Waymark looks. Waymark does not answer such a request, also not on a locked computer. "Sign in with …" works on the other site's own page, as a sign-in of that site.
- A site that keeps its session only in the page's memory shows no success signal, so its sign-in is not kept.
- There is no import from another browser's password manager, and [sync](sync.md) does not carry sign-ins to another computer.

## Where it is stored

`waymark-login.bin`, sealed by the [secret store](secret-store.md), and the settings in `waymark-login-policy.json`, both in the default profile's folder, for all profiles. Without a key store nothing is kept, and the list says so. Accounts saved by earlier releases are taken over at the first start; keep the backup of the upgrade if you may go back, because earlier releases cannot read the new format.

## Tests

`npm run test:login` runs the store, the settings and real Chrome and Edge windows on a local TLS site: classic, script-driven and two-step forms, wrong and changed passwords, codes, sign-ups, several accounts, a proxy, asking first, and an agent that tries to read the values. `npm run test:login:desktop` (after `npm run build`) does it in the desktop app and in the console, on a phone and a desktop. No real account is needed.
