# 书生额度 · 账号池（Shusheng Edu Pool）

> 书生·端砚（Intern InkStone / discovery.intern-ai.org.cn）多账号额度管理插件，给 DSH Go 用。
> 查余额、自动建 API Key、额度不足自动切换账号，删掉的号在月包补满后自动回到账号池。

An account-pool plugin for DSH Go that manages multiple Intern InkStone (Shusheng Edu) accounts:
balance checking, automatic API key creation, automatic key switching when quota runs low, and a
self-healing recycle bin that brings accounts back when the monthly package refills.

---

## 它解决什么问题

书生·端砚每个手机号注册送 1 万墨点，按「每月免费基础包」发放：每月按各自的开通日补满 1 万点（以接口返回的 `current_cycle.end_at` 为准）。
号多了以后手动记账很麻烦：哪个号还有额度、什么时候用完、用完怎么切到下一个号。

这个插件把这件事自动化：

- 一个面板看所有号的余额和状态
- 额度掉到 10% 以下自动把 DSH 使用的账号切到余额最多的那个
- 新号只需粘一次 Cookie，API Key 自动创建好
- 删掉的号不丢，等额度回血后自动回来

## 界面

| 账号池面板 | 输入框胶囊 |
|---|---|
| ![账号池面板](https://raw.githubusercontent.com/xjscum/dsh-go-shusheng-edu/main/docs/img/panel.jpg) | ![输入框胶囊](https://raw.githubusercontent.com/xjscum/dsh-go-shusheng-edu/main/docs/img/strip.jpg) |

## 功能

| 功能 | 说明 |
|---|---|
| 账号池 | 支持任意多个账号，面板分页显示（一页 5 行） |
| 余额查询 | 显示可用墨点，以及月包补满时间 |
| 自动建 Key | 保存账号时自动在平台创建一个 API Key，无需手动操作 |
| 自动切 Key | 当前账号额度 < 10% 时，自动切换到余额最多的可用账号 |
| 余额记账 | 每次查询往 `~/.dsh/quota_history.jsonl` 追加一行，可统计每天用了多少墨点 |
| 输入框胶囊 | 在输入框上方显示「书生额度 N号 ·余额 X 墨点」 |

## 安装

### 从插件市场安装

DSH Go → 插件市场 → 搜索「书生额度」→ 安装。

### 手动安装

```sh
dsh plugin --profile web add dsh-go-shusheng-edu
```

## 使用

### 1. 准备一个账号

书生目前**只支持浏览器登录**（短信验证码或账号密码，接口层强制人机验证，
程序无法绕过）。所以需要一个能看 Cookie 的手机浏览器，推荐 Alook。

1. 打开面板 → 点「下载 Alook」（或自己装一个能看开发者工具的浏览器）
2. 在浏览器里登录 https://discovery.intern-ai.org.cn
3. 打开开发者工具 → 找到 Cookie → 复制**整段**
4. 回到面板，粘进 `uaa-token` 输入框（整段 Cookie 和单个 token 都能识别）→ 点「保存令牌」

保存后插件会自动：提取手机号 → 查询余额 → 自动创建 API Key → 写入账号池。

### 2. 看余额

面板会显示每个号的：

```
1. 199****4794   余额 6765 墨点
```

状态行会显示「可用 / 查询波动 / 凭证过期」等。

### 3. 自动切换

当前账号额度低于 10% 时，插件会把 `~/.dsh/.credentials.yaml` 里的
`refs.CUSTOM_DISCOVERY_API_INTERN_AI_API_KEY` 换成余额最多的账号，1–2 秒生效，不用重启。

### 4. 回收站

点「清除账号」时账号不会真的被删，而是移入 `~/.dsh/accounts_removed.json`：

- 删除后 15 分钟检查一次（满额的号立刻回来）
- 没恢复的按接口给的 `current_cycle.end_at`（月包补满时刻）重新排期
- 到点满额（≥ 9900 墨点）自动加回账号池
- 分页那行会显示「回收站 N 个待恢复」

## 数据文件

插件只读写以下几个文件，全部在 `~/.dsh/` 下：

| 文件 | 内容 | 权限 |
|---|---|---|
| `accounts.json` | 账号池：手机号 / JWT / Cookie / API Key / 最近一次余额缓存 | 600 |
| `accounts_removed.json` | 回收站：删除的账号完整记录 | 600 |
| `quota_history.jsonl` | 余额采样流水（时间 / 手机号 / 墨点，**不含 token 或 key**） | 600 |
| `quota_switch.log` | 切号与回收站事件日志 | 600 |
| `.credentials.yaml` | DSH 的凭证文件，**只改其中一个 key 字段**，改前自动备份 | 600 |

## 隐私与安全

- 账号凭据（JWT、Cookie、API Key）只存在本机 `~/.dsh/` 下，不会上传到任何第三方
- 插件只与 `discovery.intern-ai.org.cn` 通信
- `quota_history.jsonl` 里只有手机号和余额数字，**没有 token、没有 key**
- 删除账号时凭据会保留在回收站文件里，如果想彻底删除，手动清空该文件即可

## 已知限制

1. **必须人工登录**：书生登录接口强制人机验证（返回 `B0501 Human verification failed`），
   只能浏览器登录后复制 Cookie。插件不做账号密码登录。
2. **JWT 14 天过期**：平台签发的 token 有效期 14 天，过期后需要重新粘 Cookie。
   面板会显示每个号的剩余天数。
3. **只能轮询**：DSH 的 `llm/retry`、`session/event` 事件插不到插件里，
   所以额度检查是定时轮询（当前号 60 秒，其他号 1 小时），不是请求失败后立刻切换。
4. **429 不一定是额度问题**：如果平台返回 `quota_exceeded` 但余额充足，
   通常是**对话上下文超出模型上限**（书生 deepseek 系列 100 万 token ≈ 2.5 MB 请求体），
   换号无效，需要开新对话或换模型。

## 兼容性

- 需要 DSH Go 1.0.3 或更新
- 插件协议：`package.json.dshGo` v1
- 无原生依赖，纯 JavaScript（ESM）

## 许可

MIT

## 作者

xjscum

## 更新记录

### 1.1.2（2026-12-08）

- **修复**：恢复账号时没清 `credExpired` 标记，导致恢复后的号再进回收站会被 `checkTrashDue` 永久跳过（codeRabbit review 指出）
- `restoreTrashByIndex` 现在会一并清掉 `credExpired` / `recoverNextAt` / `creditsTotal`
- `collectOne` 查询成功时也会清一次 `credExpired`，覆盖"直接重新粘 cookie"的场景

### 1.1.1（2026-12-08）

- 文档修正：删掉 README 里已移除的「剩余时间提示」说明

### 1.1.0（2026-12-08）

书生把额度规则从「7 天窗口恢复」改成「每月免费基础包」（每月按开通日补满 1 万点），这版跟着调整：

- **回收站改用月包接口**：读 `/api/tokenplan/v1/credits/packages`，用 `remaining_credits` 判余额、`current_cycle.end_at` 判补满时刻
- **回收站并进额度面板**：侧边栏只留「书生额度」一个入口，回收站列表和恢复/删除表单挪到面板底部
- **回收站每行显示**：「12-21 00:00 补满」；凭证过期（401）显示「凭证过期，需重新登录」
- **彻底移除 5h / 7d 窗口**：`usable` / `lowEnough` / `stateText` / 采集缓存全部不再读 `usage_windows`
- **状态词简化**：`在用` / `快用完` / `可用` / `无额度` / `令牌将过期` / `查询波动` / `凭证过期`，不再带恢复倒计时
- **凭证过期的号不再反复查**：原来每分钟被 `checkTrashDue` 查一次导致日志刷屏
- **胶囊刷新间隔可配**：设置页新增「胶囊刷新毫秒」（默认 60000）

### 1.0.2（2026-12-03）

- 插件设置页（切换阈值、检查频率、令牌提醒天数）
- 回收站面板（恢复 / 彻底删除）
