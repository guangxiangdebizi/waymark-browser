# Waymark Browser security policy

## Report privately

On the [Security tab](https://github.com/guangxiangdebizi/waymark-browser/security), choose **Report a vulnerability**. Do not post details in an issue, discussion or pull request. If the option is unavailable, keep the details private until the channel opens.

Security fixes target the **latest release**. If you observed the problem on an older version, include that version and say whether you checked the latest one.

Include the Waymark version, OS, browser engine, client, access mode and relevant settings. Describe who could do what, what permission they had, what you expected and what actually happened. Give minimal steps using a local test page, fictional accounts and placeholder values. Describe token scopes and profile limits by name only.

**Never send cookies, tokens, passwords, keys or recordings of people.** Leave out real profiles, saved sign-ins, network captures, screenshots of private pages and raw logs. A short, redacted error message is enough.

## What to report

Report a failure of a documented security boundary. Examples include an unrelated website controlling Waymark, a limited token accessing a different profile outside its grant, the upload tool selecting a file outside its allowed roots, or a saved password appearing in an agent reply. These are reporting criteria, not confirmed defects.

## What to expect

- [Local access](docs/access.md): in the default `legacy-loopback` mode, local programs have full control without a token. This does not grant the same access to web pages. Enable token mode to require credentials except on the three health probes. A program running as your OS user can read your master token; use a separate OS account or container for isolation.
- [Secret storage](docs/secret-store.md): sealing selected files does not isolate them from software running as you. The optional `file` backend keeps the key in a file. Without a usable store, older plaintext files may remain in use. Shared configuration files are not rewritten.
- [Saved sign-ins](docs/protected-login.md): by default an agent can use a saved sign-in without asking. The website receives the credentials and the agent can use the resulting session. Choose **Ask me first** to require approval for each saved sign-in.
- [Local files](docs/security.md): the upload tool can select eligible files under the configured roots. The defaults include Downloads, Desktop, Documents, Pictures and the staging folder. Set `uploads.allowedRoots` to `[]` and restart to disable file selection by this tool.
