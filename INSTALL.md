# Chronicle 安装与使用指南

> 面向非技术用户的完整说明。全程只需要复制粘贴命令，或直接双击安装器。
> 默认把记录保存在本机个人目录 `~/.chronicle/`。开启云端模型后，整理或复核会将相关内容发给所选服务。开启同步后，同步目录也会有副本。

---

## 30 秒速查表

| 我想…… | 怎么做 |
| --- | --- |
| 安装 / 升级 | 双击 `install.command`，选 `1` |
| 打开时间线 | 安装后打开 <http://127.0.0.1:3777/> |
| 查看是否在记录 | `node daemon.mjs --status` |
| 暂停 / 恢复记录 | 时间线页面顶栏的「⏸ 暂停 / ▶ 恢复」 |
| 改隐私规则（屏蔽某应用/网站） | 时间线页面右上角「⚙ 设置」 |
| 接入 AI 工具 | 菜单栏「AI 工具接入…」，或 `node mcp-install.mjs --target all --yes` |
| 检查 AI 接入状态 | `node mcp-install.mjs --list` |
| 开机自启（登录自动记录） | 安装时默认已注册；手动刷新：`npm run service:install` |
| 临时停止自启 | `npm run service:uninstall`（保留所有数据） |
| 手动整理旧数据 | 先预览 `npm run maintain:dry`，确认后 `npm run maintain` |
| 卸载但保留数据 | `node uninstall.mjs --keep-data` |
| 卸载并删除全部数据 | `node uninstall.mjs`（不可恢复） |

> 所有命令都在 Chronicle 项目文件夹（含 `package.json` 的目录）里执行。不确定时先
> `cd` 到该目录，例如 `cd ~/Downloads/chronicle`。

---

## 1. 系统要求

- macOS（采集依赖 Accessibility / AppleScript；仅支持 Mac）
- Node.js（运行环境）最低 20 版，推荐 **24 版**（可用 [nodejs.org](https://nodejs.org/zh-cn) 安装包或 `brew install node`）
- Xcode 命令行工具（提供 `swiftc`，用于编译采集守护）：
  终端运行 `xcode-select --install`，按提示安装即可
- 磁盘空间：很小（纯文本数据；10 万事件约几十 MB，压缩后更小）

检查环境（在项目目录执行）：

```sh
node --version       # 推荐 24 版
npm --version
swiftc --version     # 没有就运行 xcode-select --install
```

---

## 2. 安装

### 方式 A：双击安装（推荐）

1. 在 Finder 里双击项目目录下的 **`install.command`**（macOS 会用「终端」打开它）。
2. 安装器会自动检查 Node.js / npm / swiftc；缺哪个会给出安装提示。
3. 在菜单里输入 `1` 回车 → 选择「安装 / 升级 Chronicle」。
4. 看到「安装 / 升级完成」即可。

> 首次双击如果被 macOS 拦截（提示"无法打开，因为来自身份不明的开发者"），
> 请右键点 `install.command` →「打开」→ 再点「打开」。
> 也可以在终端执行 `chmod +x install.command` 后再双击。

### 方式 B：终端命令

```sh
cd /path/to/chronicle     # 进入项目目录
npm install               # 安装 Node 依赖（首次需要）
npm run setup             # 编译采集守护 + 建数据目录 + 装权限主体 + 权限引导
```

`npm run setup` 会做这些事：

1. 用 `swiftc` 编译采集守护（`swift/chronicle-daemon.swift`）；
2. 创建数据目录 `~/.chronicle/`（隐私规则 `config.json` 首次会写入安全默认值）；
3. 安装 `~/.chronicle/Chronicle Helper.app`（系统权限挂在这个 app 上，之后授权一次长期有效）；
4. 弹出「辅助功能」授权引导卡片，并打开系统设置对应页面；
5. **默认注册开机自启**（launchd：登录自动启动、崩溃自动拉起）。

### 授权辅助功能（必做）

1. 安装时屏幕上会出现一张琥珀色引导卡片；
2. 按卡片提示：系统设置 →「隐私与安全性」→「辅助功能」；
3. 把卡片左侧的 **Chronicle Helper** 图标拖进列表（或点「+」选择 `~/.chronicle/Chronicle Helper.app`），并打开开关；
4. 授权生效后卡片会自动消失。

> 只有「辅助功能」一项是采集必需的。浏览器标签 URL 需要 **「自动化」** 权限：
> 首次读取浏览器标签时会弹一次系统确认，点「允许」即可。拒绝也不影响其他记录，
> 只是拿不到网址。
>
> **「屏幕录制」可选**：微信、终端这类应用不让 Chronicle 直接读字。授权后，Chronicle 会截下你
> 正在用的那一个窗口，在这台 Mac 上认出上面的字，只留文字，图片认完就丢。不授权就不截，
> 其他记录照常。时间线「设置 → 隐私」里可以关掉「截图认出读不到的字」。

---

## 3. 打开时间线

安装程序默认会启动后台服务。打开 <http://127.0.0.1:3777/>，在页头查看记录状态。如果无法连接，请在项目目录执行 `npm run daemon`，等服务启动后再刷新页面。

首次安装后，等待约 10 分钟再查看第一个时间段。生成摘要需要先在右上角的设置中启用模型。

### 核对记忆和查看使用情况

打开[本机记忆页](http://127.0.0.1:3777/?view=memory)，可以分别查看短摘要、项目进度和判断原则的更新时间。模型拒绝某段材料时，页面会提示哪些整理工作尚未完成。已暂停的摘要可以手动重试，其他时段照常整理。

逐条核对决定、承诺、称呼和话题。确认一个称呼只会确认名字，话题需要另行核实。承诺缺少具体对象时，请先补全称呼。若页面提示内容有变化，请刷新后重新核对。

建议用 Node.js（运行环境）24 版查看完整的助手调用统计。缺少内置数据库的旧版本仍可查记忆，但可能没有调用统计。最近 30 天的统计只在本机保存调用类别、次数和首末时间，不包含提问或草稿。调用次数无法说明助手是否采纳建议。盲测会分别列出带记忆后改善、持平和变差的情况。

---

## 4. 日常管理

### 暂停 / 恢复

- 时间线页面顶栏：`⏸ 暂停` / `▶ 恢复`（暂停时顶栏有琥珀色「已暂停」标记）。
- 暂停期间不采集任何事件；恢复后从当前状态继续。

### 隐私规则

时间线右上角「⚙ 设置」可编辑：

- **总开关**：关闭 = 完全停止记录；
- **blocklist（阻断名单）**：每行一条，如 `app:com.1password.*`、`url:*banking*`；
- **allowlist（白名单）**：留空 = 观察所有未被阻断的应用；填写后只观察名单内应用；
- **规则语义：block 永远赢**（同时命中白名单与黑名单时一律阻断，不会记录内容）；
- 保存后如果采集在运行，会自动重启观察让规则立即生效。

被规则抑制的采样只写一行**无内容**的审计记录（时间 + 原因，如 `app-blocklist`），
不写应用名、窗口标题或网址。

### 查看状态 / 停止

```sh
node daemon.mjs --status    # 是否运行、当前段、累计事件
node daemon.mjs --stop      # 停止记录器（数据保留，下次启动继续累积）
```

### 开机自启（launchd）

安装时默认已注册。手动管理：

```sh
npm run service:install     # 注册/刷新自启（登录自动运行、崩溃自动拉起）
npm run service:uninstall   # 移除自启（保留数据与程序）
```

自启日志在 `~/.chronicle/logs/`（URL 一律脱敏，不记录标题/网址内容）。

### 长期使用：保留与压缩（可选）

默认**不会自动删除任何数据**。如需自动清理旧数据，编辑 `~/.chronicle/config.json`：

```json
{
  "maintenance": {
    "retentionDays": 90,
    "compressAfterDays": 7
  }
}
```

- `retentionDays: 0`（默认）= 永不自动删除；
- `compressAfterDays: 7`（默认）= 把 7 天前已关闭的旧段透明压缩成 `.gz`（读取/搜索无感）；
- 手动维护：`npm run maintain:dry`（只预览，不删不改）→ `npm run maintain`。

---

## 5. 接入智能助手

通过 MCP（模型上下文协议）接入后，助手默认能使用两个工具。

- **`recall`（唤起记忆）**。助手用一句话描述当前任务，查找相关的项目进度、偏好和以往的纠正。需要细节时可以继续追问。即使采集已暂停，也能查到已保存的记忆。
- **`review`（检查成果）**。助手提交你的要求、必要背景和草稿，请已配置的模型对照你的判断原则和以往的纠正，给出修改建议。

服务会提示助手在开始任务时查记忆、交付重要成果前做检查。具体是否调用由助手和客户端决定。默认不开放暂停和恢复采集等控制功能。

**隐私提醒**　接入的助手可以看到工具返回的内容。检查成果时，要求、背景、草稿和相关记忆会发给你配置的模型服务。请只接入可信的助手。使用云端模型时，请勿提交不宜外发的材料。

支持 Claude Code、Claude Desktop、Cursor、Codex CLI 和 VS Code 五种客户端。已经接入当前项目的客户端无需重新安装，重启客户端即可刷新工具列表。

### 方式 1：菜单栏「AI 工具接入…」（最省事）

点击菜单栏的 Chronicle 图标 →「**AI 工具接入…**」→ 按提示复制/写入配置。
它内部调用 `node mcp-install.mjs --print`，生成标准配置片段：

```json
{"mcpServers":{"chronicle":{"command":"/usr/local/bin/node 或 which node 的绝对路径","args":["/绝对路径/mcp-entry.mjs"]}}}
```

> ⚠️ 手动写配置时注意：`command` 建议写 **node 的绝对路径**（终端里 `which node` 的输出）。
> Claude Desktop / Cursor / VS Code / Codex 这类图形客户端启动子进程时 PATH 通常不含
> Homebrew（`/opt/homebrew/bin`），只写 `node` 会找不到解释器。用 `mcp-install.mjs`
> 自动写入时会自动使用绝对路径。

### 方式 2：命令行（可选择性接入）

```sh
# 先预览（dry-run，默认不写任何文件）：
node mcp-install.mjs --target all

# 确认后真正写入（写前自动备份原配置；失败自动恢复）：
node mcp-install.mjs --target all --yes

# 只接入某一个：
node mcp-install.mjs --target cursor --yes
```

`--target` 可选：`claude-code`、`claude-desktop`、`cursor`、`codex`、`vscode`、`all`。

查看每个客户端当前是否已配置：

```sh
node mcp-install.mjs --list
```

写入前的备份在同目录，形如
`claude_desktop_config.json.chronicle-backup-20261110T073045123Z`；
出问题把这个备份文件改名回原文件名即可恢复。

### 各客户端分步说明

#### ① Claude Code（命令行）

```sh
node mcp-install.mjs --target claude-code --yes
# 或手动执行它打印的命令：
claude mcp add chronicle -- "$(which node)" /绝对路径/mcp-entry.mjs
```

完成后新开一个 Claude Code 会话，按下方「验证接入是否成功」检查。

#### ② Claude Desktop（桌面 App）

```sh
node mcp-install.mjs --target claude-desktop --yes
```

写入 `~/Library/Application Support/Claude/claude_desktop_config.json` 的
`mcpServers.chronicle`。**完全退出并重启 Claude Desktop**，在
Settings → Developer 里能看到 `chronicle` 工具即成功。

#### ③ Cursor

```sh
node mcp-install.mjs --target cursor --yes
```

写入 `~/.cursor/mcp.json` 的 `mcpServers.chronicle`，重启 Cursor 后在
Settings → MCP 中确认。

#### ④ Codex CLI

```sh
node mcp-install.mjs --target codex --yes
```

会向 `~/.codex/config.toml` **追加**（不会重复写入）：

```toml
[mcp_servers.chronicle]
command = "/usr/local/bin/node 或 which node 的绝对路径"
args = ["/绝对路径/mcp-entry.mjs"]
```

重启 Codex 后生效。若已存在同名 section，脚本只提示、不改动。

#### ⑤ VS Code

```sh
node mcp-install.mjs --target vscode --yes
```

写入 `~/Library/Application Support/Code/User/mcp.json` 的 `servers.chronicle`
（VS Code 形态，含 `"type": "stdio"`），重启 VS Code 生效。

### 验证接入是否成功

```sh
node mcp-install.mjs --list      # 对应客户端 configured: true
```

重启助手，确认工具列表中有 `recall`（唤起记忆）和 `review`（检查成果）。要观察助手会不会主动使用它们，可以在新对话里直接布置任务。

- 「帮我继续写上次那份产品介绍，先给我一版面向客户的开场白。」
- 「给客服团队写一份培训大纲，列出每节课的目标和练习。」

查看助手的工具调用记录，区分它是否查过记忆、是否检查过成果。接入状态只说明客户端已保存配置。

### 可选的旧版工具

如果原来的工作流程依赖旧版 9 个工具，在客户端的 `args`（启动参数）里，紧跟 `mcp-entry.mjs` 的实际路径加上 `--legacy-tools`（旧版工具模式），例如 `["/绝对路径/mcp-entry.mjs", "--legacy-tools"]`。重启客户端后会切换到旧版 9 个工具，包括采集控制。去掉这个参数再重启，就会恢复默认的两个工具。

配置中使用的是 `mcp-entry.mjs` 的绝对路径。移动了项目目录后，请更新客户端中的路径。

---

## 6. 升级

```sh
cd /path/to/chronicle
git pull                  # 如果你用 git 管理
npm install               # 依赖有变化时
npm run setup             # 重新编译 + 刷新自启（会保留已有配置与数据）
node mcp-install.mjs --target all --yes   # 项目路径变了才需要
```

也可以直接双击 `install.command` 选 `1`。**升级不会删除已有活动记录或隐私配置。**

---

## 7. 卸载

```sh
# 只移除开机自启（保留程序与数据）
npm run service:uninstall

# 卸载程序，但保留活动记录与隐私配置
node uninstall.mjs --keep-data

# 完全卸载（删除程序、权限主体、自启项、全部活动记录；不可恢复）
node uninstall.mjs
```

卸载后如需彻底移除辅助功能授权，可到
系统设置 →「隐私与安全性」→「辅助功能」里手动删除 Chronicle Helper。

---

## 8. 常见问题（FAQ）

**Q1：浏览器打不开 <http://127.0.0.1:3777/>？**
记录器没在运行。先 `npm run daemon`；或检查 `node daemon.mjs --status`。
若提示端口被占用，换端口：`node daemon.mjs --port 3778`（时间线地址相应变成 3778）。

**Q2：状态是「采集中」，但时间线没有记录？**
① 先确认系统设置 → 隐私与安全性 → 辅助功能里 Chronicle Helper 已勾选；
② 观察几分钟：只有应用切换、窗口标题变化、网址变化、焦点变化才会产生事件；
③ 如果前台应用被隐私规则 block（例如 1Password），本来就不会记录内容。

**Q3：网址一直不显示？**
浏览器标签 URL 需要「自动化」权限：首次会弹系统确认，点允许。
另外 Firefox 不提供可靠的标签 URL 读取接口，Chronicle 会诚实跳过 URL（记录继续）。
Safari 的私密浏览检测是启发式的；如需彻底不记录 Safari 网址，可在
`~/.chronicle/config.json` 的 `privacy` 段设 `"excludeSafariURLs": true`。

**Q4：开机自启失效？**
`npm run service:install` 重新注册；查看 `~/Library/LaunchAgents/com.chronicle.daemon.plist`
是否存在、日志 `~/.chronicle/logs/` 有没有报错。

**Q5：接入后找不到 `recall`（唤起记忆）和 `review`（检查成果）？**
① 重启对应 AI 工具（有些客户端需要完全退出重开）；
② `node mcp-install.mjs --list` 确认 configured: true；
③ 确认 `mcp-entry.mjs` 的路径仍然有效，启动参数中没有 `--legacy-tools`（旧版工具模式）。

**Q6：会记录哪些内容？**
授权辅助功能后，默认可能记录应用、窗口标题、网址、窗口文字、选中的文字和你输入的内容。可在「设置 → 隐私」关闭「记录窗口里的文字」。

如果另行开启截图认字并授予屏幕录制权限，程序会在本机识别当前窗口中的文字，不保存截图。开启模型整理后，相关内容会发给你选择的模型服务。

接入助手后，助手可以读取工具返回的内容。检查成果时，模型服务会收到任务背景、草稿和相关记忆。

**Q7：数据存在哪里？怎么彻底删掉？**
`~/.chronicle/`（`config.json`、`segments/`、`summaries/`、`logs/`、`index/`）。
如要保留设置，请在时间线右上角打开齿轮，选择「数据」中的「清空全部记录」。删除本机数据不会一并删除同步目录、备份或模型服务已接收的内容。

**Q8：LLM 摘要没生成？**
打开时间线右上角的齿轮，在“模型”里检查服务地址、模型名称和密钥，测试连接后启用整理。密钥单独保存在本机，请不要把密钥粘贴到项目文件里。

---

## 9. 隐私与数据位置

| 路径 | 内容 |
| --- | --- |
| `~/.chronicle/config.json` | 隐私规则（blocklist/allowlist）、采集开关、摘要与维护配置 |
| `~/.chronicle/segments/` | 活动事件（每 10 分钟一段，JSONL） |
| `~/.chronicle/summaries/` | AI 摘要（Markdown） |
| `~/.chronicle/index/` | 检索索引（SQLite，可删，会自动重建） |
| `~/.chronicle/logs/` | 运行日志（URL 脱敏，只记状态/计数/错误） |
| `~/.chronicle/Chronicle Helper.app` | 权限主体（辅助功能授权挂它身上） |

- 不录屏、不录音、不保存截图。授权辅助功能后，默认可能记录应用、窗口标题、网址、窗口文字、选中的文字和你输入的内容。可在「设置 → 隐私」关闭「记录窗口里的文字」。
- 被隐私规则抑制的采样只留无内容的审计行（时间 + 原因），不留标题/网址。
- 备份本机数据时请保护好密钥文件和个人记录。若已启用同步，还需单独管理同步目录中的副本。

---

## 10. 需要更多帮助

- 接入器细节与安全约束：`node mcp-install.mjs --help`
