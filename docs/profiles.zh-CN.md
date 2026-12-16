# 多账号 Profile：几个账号同时在线

[English](profiles.md)

一个 profile 就是一份独立的浏览器存储：cookie、localStorage、IndexedDB、缓存，以及 Waymark 自己保存的会话 cookie 副本。每个标签页从打开到关闭都属于同一个 profile。同一个网站开在两个 profile 的标签里，就是两份互不相干的登录，可以同时在线：在一个标签里登录 B 账号，不会把另一个标签里的 A 账号顶掉；切换账号也不用再退出、重新登录（issue #24）。

`default` 是 Waymark 一直在用的那份（`browser.userDataDir`）。什么都不配置时只有它一个，而且和 0.7.6 完全一样：目录、cookie、行为都不变。

## 声明 profile

写在设置文件里（桌面版是 `APP/data/electron-settings.json`，其他情况是 `settingsFile` 指向的文件）：

```json
{
  "profiles": {
    "xhs-a": { "label": "小红书 A" },
    "xhs-b": { "label": "小红书 B", "color": "#2f9e44", "proxy": "http://127.0.0.1:7891" }
  }
}
```

| 键 | 含义 |
|---|---|
| 名字（键名） | 1–32 个小写字母、数字、`-` 或 `_`。`default` 已被占用。 |
| `label` | 显示在这个 profile 的标签上，不写就用名字。 |
| `color` | 标签上标记的颜色（`#rgb` 或 `#rrggbb`），不写会自动挑一个。 |
| `userDataDir` | 数据放在哪，不写是 `APP/data/electron-profile/profiles/<名字>`。 |
| `proxy` | 这个 profile 的所有地址都走这个代理：`direct`、`http://host:port`、`https://host:port`、`socks5://host:port`、`socks4://host:port`；要用户名的代理写 `http://用户名:密码@host:port`。见 [proxy.zh-CN.md](proxy.zh-CN.md)。 |
| `engine` | 可选引擎：`auto`、`electron`、`chrome`、`edge`、`chromium` 或 `firefox`。 |
| `typing` | 可选打字速度档位（`slow`、`normal`、`fast`、`burst-paste`、`instant`）或自定义节奏对象。 |

手动修改设置文件后要重启 Waymark。配置写错（名字不合法、代理地址解析不了）时，Waymark 会在启动时停下，报出是哪一项设置有问题；不会带着错误配置启动，把流量发错地方。

## 在线更新

`waymark profiles --configure work --proxy direct` 新建或更新名为 `work` 的配置。也可以调用 MCP 工具 `profiles`，参数为 `{"action":"configure","profile":"work","proxy":"direct"}`，或向 `PATCH /api/profiles/work` 提交 `{"proxy":"direct"}`。变更会写入设置文件。还可以修改 `label`、`color` 和 `typing` 速度档位。

**读哪个文件、写哪个文件。** 桌面版使用默认 `settingsFile` 时，启动会读两个文件：先读 `data/settings.json`（兜底文件，兼容旧安装），再读 `data/electron-settings.json`。`profiles` 按名字合并：第二个文件里有的名字整条替换第一个文件里的同名配置，只在第一个文件里的名字照常可用。修改只写入配置的 `settingsFile`（`data/electron-settings.json`，第一次修改时创建），从不写兜底文件；所以桌面文件也有某个名字时，只改兜底文件里的这条不会生效。自定义 `settingsFile` 和 Chromium 服务器模式只读写那一个文件。`waymark profiles` 末尾列出 `--configure` 写入的文件、按顺序读到的文件和被覆盖的名字（MCP `profiles` 的 `settings.writeTarget`、`settings.layers`、`settings.shadowed`；只有名字和路径，不含设置值），`--configure` 的返回里也有 `settingsFile`。

切换代理前，先保存工作，结束活动任务，关闭人工控制的标签页。切换会关闭该配置的运行中标签页并释放对应引擎，不影响其他配置。参数校验失败不会关页；后续写盘失败时，已关闭的页面不会自动重开。代理凭据、分片、默认配置和引擎选择仍需修改文件并重启。

重启后，系统保留已保存的代理任务标签 ID，首次使用时按当前规则选择引擎。未分片实例上也可用 `waymark profiles --park NAME` 驻留释放空闲具名 profile 的浏览器进程，标签在下次访问时懒恢复。

## 怎么用

| | MCP | CLI |
|---|---|---|
| 列出 profile、各自开着的标签、各自怎么上网 | `profiles` | `waymark profiles` |
| 在某个 profile 里开标签 | `tabs {"action": "new", "url": ..., "profile": "xhs-a"}` | `waymark open URL --profile xhs-a` |
| 以某个 profile 打开地址 | `navigate {"url": ..., "profile": "xhs-a"}` | `waymark goto URL --profile xhs-a` |
| 只看一个 profile 的标签 | `tabs {"action": "list", "profile": "xhs-a"}` | `waymark tabs --profile xhs-a` |
| 某个 profile 的 cookie | `cookies {"action": "export", "profile": "xhs-a"}` | `waymark cookies export --profile xhs-a` |
| 某个 profile 的登录状态 | `auth_status {"profile": "xhs-a"}` | `waymark auth --profile xhs-a` |

- `navigate` 带 `profile` 时，如果当前会话的标签就在这个 profile 里，就用这个标签；否则在这个 profile 里新开一个标签，结果的 `note` 会说明。用 `page` 指定的标签必须已经在这个 profile 里：标签不能换 profile，不满足时调用以 `USAGE` 失败。
- `tabs` 列表里，属于具名 profile 的标签带 `profile` 字段；`default` 的标签和以前一样，不带这个字段。
- 标签里打开的东西都留在原来的 profile 里：`target=_blank` 链接、`window.open`，以及窗口菜单里的“在新标签页中打开链接”“在新标签页中打开图片”“复制此标签页”和划词搜索。新建标签按钮和 Ctrl+T 打开的是 `default` 标签。
- `download` 用标签所在 profile 的 cookie 和网络。`auth_status` 每次只查一个 profile，不写就是 default；声明了 profile 时，结果里带 `profile` 和全部 `profiles` 的列表。
- 在窗口里，具名 profile 的标签顶部有一条这个 profile 颜色的线，标题前面显示它的名称。
- 在具名 profile 标签里执行的每一步，ledger 里都记有 `"profile": "<名字>"`。

## 隔离了什么，没隔离什么

隔离的：cookie、localStorage、IndexedDB、缓存、Service Worker、给网站的权限，以及网络出口（这个 profile 或某条规则配了代理时）。走代理时 WebRTC 只能走代理那条路（`disable_non_proxied_udp`），网页没法通过它拿到本机地址。

没有隔离：设备指纹（User-Agent、语言、时区、屏幕、Canvas、WebGL）。各 profile 统一呈现本机真实浏览器环境。

## 数据、删除、改名

- 桌面版里，每个 profile 的数据都在它的 `userDataDir` 里（默认 `APP/data/electron-profile/profiles/<名字>`），也包括它自己的 `waymark-session-cookies.json`；`default` 仍然是 `APP/data/electron-profile/`。
- Chrome 驱动（`npm run server`，由 Playwright 启动 Chromium）下，每个具名 profile 是放在同一位置的一个独立 profile，第一次用到时才启动。
- 从设置里删掉一个 profile 不会删它的数据。已经开着的标签在 Waymark 重启前照常工作；重启以后再按名字要它，会被拒绝，并给出现有 profile 的列表。要删数据就删掉对应的文件夹。给 profile 改名等于新建一个空的：先把旧文件夹改成新名字（或者把 `userDataDir` 指向旧文件夹）。
- 只有标签实际使用某个 profile 时，Waymark 才打开该 profile 的存储。

## 多个 agent 同时用

每个 agent 和以前一样在各自的标签里干活；profile 是标签的属性，跟 agent、会话都无关。两个 agent 可以同时在两个 profile 的标签里工作。agent 的“当前标签”（不写 page 时）是它上次用过的标签，不管它在哪个 profile 里。所以用了多个 profile 时，给 `navigate` 带上 `profile`，或者每次调用都写明标签 id。

## 限制

- Chrome 驱动没法应答要用户名的代理。Waymark 在那里自己发的请求（download、auth_status 探测）走的是 Node 的网络，不认任何代理：设置里应该走代理的地址，会以 `USAGE` 拒绝，不会改成直连发出去。桌面版没有这两个限制。
- 每个 profile 是一个 Chromium 存储分区，占的内存和普通标签一样，随它开着的标签数量增长。
