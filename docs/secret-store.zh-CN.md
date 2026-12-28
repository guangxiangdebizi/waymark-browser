# 密钥存储

[English](secret-store.md)

凡是能用来登录的内容，Waymark 都加密后再保存：代理的用户名和密码、节点池的订阅地址和节点、会话 cookie 副本、保存的登录账号。密钥由操作系统保管。无法加密时就不保存，绝不退回明文。

## 加密了什么

| 内容 | 加密文件 |
|---|---|
| `profiles.<名字>.proxy`、`proxy.default`、`proxy.rules[].server` 里的用户名和密码；`network.subscriptions` | `data/secrets/settings.enc`。设置文件里只留引用，例如 `http://{secret:login-3f9a…}@host:port`。 |
| [`notifications.channels`](notifications.zh-CN.md) 的地址和签名密钥 | `data/secrets/settings.enc`，设置文件里只留引用 |
| 节点池的节点 | `data/network/nodes.enc` |
| 各 Electron profile 的会话 cookie | profile 文件夹里的 `waymark-session-cookies.enc` |
| 用 Chrome、Edge、Chromium、Firefox 或 Camoufox 的 profile 的会话 Cookie；Windows 无法加密、且密钥是文件时，前三种是全部 Cookie（[见下](#windows-无法加密-cookie-时)） | profile 文件夹里的 `waymark-engine-cookies.enc` |
| 所有 profile [保存的登录](protected-login.zh-CN.md) | 默认 profile 文件夹里的 `waymark-login.bin` |

每个文件都用 AES-256-GCM 加密（`wmenc:v1:<密钥 id>:…`），只有当前用户可读。`data/secrets/keyring.json` 记录密钥 id 和加密文件清单，里面没有可直接使用的密钥。

代理密码和订阅地址照旧写进设置文件即可。下次启动时 Waymark 会把它们加密，文件其余内容保持原样。0.29 及更早版本留下的明文文件在首次启动时加密，确认加密副本能读回后才删除原文件。

## 密钥在哪里

| `WAYMARK_KEY_BACKEND` | 由谁保管 |
|---|---|
| `os-dpapi` | Windows，绑定当前 Windows 账户 |
| `os-keychain` | macOS 登录钥匙串 |
| `os-libsecret` | Linux 的 GNOME Keyring 或 KWallet，需要 `secret-tool`（软件包 `libsecret-tools`） |
| `electron-safe-storage` | Electron 的 safeStorage，上面的方式不可用时使用 |
| `file` | 明文密钥文件 `data/secrets/<密钥 id>.key`，只有当前用户可读 |

可以设成环境变量，也可以写进实例的配置文件：`"environment": { "KEY_BACKEND": "file" }`。写进文件后，不论怎么启动都有效。

不设这个变量时使用系统自带的方式。Waymark 不会自动选 `file`：服务器上没有钥匙串、并且文件夹权限已经足够时，才手动设置它。此时 `/api/health` 会显示 `"weak": true`。

没有可用的密钥存储时，Waymark 照常启动并说明原因，但不再保存新的机密：会话 cookie 随应用退出而失效，节点每次启动重新获取。旧版本留下的明文文件继续使用，并列在 `/api/health` 的 `secrets.plaintext` 里。

## Windows 无法加密 Cookie 时

Chrome、Edge 和 Chromium 用 Windows 的数据保护加密 Cookie。有些会话里它不起作用，例如更新后电脑自动重启、还没有人登录过。这时浏览器显示已登录，却什么都没存，一关就掉。Waymark 会在 `profiles`、profile 卡片和 `waymark doctor` 里提示。

1. **先解锁电脑，或用密码登录 Windows，再重启 Waymark。** `waymark doctor` 不再提示，就能照常保存登录。
2. **还不行，**就给 Waymark 设置 `WAYMARK_KEY_BACKEND=file` 并重启。它会自己加密保存这些浏览器的 Cookie，大约每十秒一次，并在打开第一个页面前放回去。密钥是一个你的 Windows 用户能读的文件，保护弱于 Windows 自带的：不要把 `data/secrets` 和 profile 一起复制或备份。匿名 profile 不保存。Windows 恢复后它也继续这样保存，免得下一次又碰上时丢登录；去掉这个设置再运行 `waymark secrets --rotate`，就不再保存。

## 查看和更换密钥

```bash
waymark secrets            # 状态、密钥存储、密钥 id、加密文件数量
waymark secrets --rotate   # 换新密钥，重新加密所有文件并删除旧密钥
```

更换途中退出或崩溃，下次启动会继续完成；更换失败则立即还原。如果某个 profile 所在的磁盘没有连接，它的文件会继续使用旧密钥，直到之后的 `--rotate` 能访问到它。

在 macOS 和 Linux 上，更换之后，之前做的备份就打不开了，因为旧密钥已经删除。

## 拒绝启动时

`SECRET_STORE_UNAVAILABLE` 表示加密文件还在，但读不到密钥。这时 Waymark 不改动任何文件。

- **钥匙串锁定或没有运行：** 解锁后重新启动。
- **`data/secrets` 丢失或损坏：** 从备份恢复这个文件夹。
- **数据来自另一台电脑或另一个账户：** 密钥没有一起过来。复制设置后重新填写密码。
- **密钥已丢失：** 停止 Waymark，删除 `data/secrets` 和提示里列出的文件，把设置里的每个 `{secret:…}` 换回密码或订阅地址，再重新登录各网站。

0.29 及更早版本读不了加密文件。要退回旧版本，请恢复升级前的备份。

## 局限

- 它防的是文件被复制、备份外泄或被其他用户读取。以你的身份运行的程序仍然可以向操作系统要到密钥。
- `config/local.json` 和 `WAYMARK_CONFIG` 指定的文件可能由多个实例共用，所以不会改写。密码请写在设置文件里；如果在别处发现，Waymark 会提示。
- 删除的明文文件在被覆盖之前仍可能留在磁盘和备份里。如果这样的磁盘或备份泄露过，请更换相关密码。
- Chromium 自己的 cookie 数据库由 Chromium 保护，Waymark 不改动它。
