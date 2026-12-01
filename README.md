# Magpie CLIProxyAPI Quota

一个只查询额度的 [magpie](https://usemagpie.ai/) 插件，分别显示上游 CLIProxyAPI 中的 Claude 和 Codex OAuth 订阅。插件注册两个独立的供应商：`cliproxy-claude` 与 `cliproxy-codex`。每个上游账号有独立的 Magpie 登录记录和额度窗口。

## 1. 安装

将整个目录保存在一个长期使用的位置。Magpie 会从该目录加载插件，而不是复制它。

```sh
magpie plugin add ./magpie-cliproxy-quota
magpie plugin --json
```

也可以在 Magpie 的 Plugins 页面添加这个文件夹。插件没有第三方 npm 依赖。Magpie 使用自带的 Bun 插件宿主；独立命令和测试仅在 Node.js 26 上实际测试过；按所用 API，理论上支持 Node.js 20.3+，也可使用支持相应 API 的 Bun。

## 2. 连接 CLIProxyAPI

需要上游服务地址和管理密钥（Management Key），普通模型 API Key 不能替代管理密钥。远程连接需要 CLIProxyAPI 启用远程管理；v8 配置为 `management.allow-remote`，旧版配置为 `remote-management.allow-remote`。建议使用 HTTPS 或 SSH 本地端口转发，不要公开管理接口。插件默认拒绝非本地 HTTP；仅在可信网络中明确选择允许时才发送管理密钥。

### 单个账号登录

先在 CLIProxyAPI 自带的管理页面找到账号的凭据文件名，或用下列命令发现账号。以下命令在 Bash / Zsh 中运行，在插件目录内执行；输入的密钥不会回显，也不会出现在命令历史中。

```sh
export CLIPROXY_BASE_URL='http://127.0.0.1:8317'
printf 'Management key: '
read -rs CLIPROXY_MANAGEMENT_KEY
printf '\n'
export CLIPROXY_MANAGEMENT_KEY
node cli.mjs list
```

`list` 显示提供商、凭据文件名、id、auth_index 和状态；不显示密钥或 OAuth token。

在 Magpie 中执行：

```sh
magpie plugin login cliproxy-claude
magpie plugin login cliproxy-codex
```

每次登录填写：

- CLIProxyAPI server URL：例如 `http://127.0.0.1:8317` 或 `https://proxy.example.com`，也允许反向代理的路径前缀。
- Management API version：默认 Auto（先 v8，再 v0）；可强制选择版本。
- Allow non-loopback plain HTTP：默认 No。
- CLIProxyAPI management key：上游管理密钥，隐藏输入。
- Exact credential name, id or auth_index：上一步列表中的一个唯一值，例如实际的 `claude-xxx.json`。

多个账号可以重复登录。插件按服务器地址、供应商与凭据 id 区分账号，即使邮箱相同也不合并。每次刷新时重新读取账号列表，查找对应凭据当时的 auth_index。凭据被删除或身份不明确时会报告错误。

### 批量导入（需要支持 auth.import 的较新 Magpie）

将 `import.example.json` 复制为一个本地 JSON 文件，修改 `baseURL`。插件默认导入该供应商所有未禁用的账号。通过 Magpie 供应商的“从文件导入账号”入口选择这个 JSON 文件；分别在 CLIProxyAPI · Claude 和 CLIProxyAPI · Codex 下导入一次。

如果描述文件未填写密钥，请在启动 Magpie 前同时设置 `CLIPROXY_MANAGEMENT_KEY` 和 `CLIPROXY_BASE_URL`。只有当描述文件中的服务器地址与环境变量中的地址规范化后完全一致（包括端口和路径前缀）时，插件才会发送环境变量中的密钥。使用非本地 HTTP 时，还必须显式设置 `CLIPROXY_ALLOW_INSECURE=1` 并在描述文件中设置 `allowInsecure: true`。

如果图形界面没有继承终端变量，可以逐账号登录，或者在仅当前用户可读的临时 JSON 文件里填写 `managementKey` 后导入，再删除临时文件。不要导入实际的上游 OAuth 凭据文件，不要提交含密钥的 JSON 到 Git。Magpie 当前宿主的每次文件导入最多处理 100 个结果。

上游新增账号后需要再次导入或登录；插件不会自动写入 Magpie 的账号列表。

### 查看额度

```sh
magpie quota cliproxy-claude cliproxy-codex
magpie quota cliproxy-claude cliproxy-codex --json
```

也可在 Magpie 的用量页面和供应商账号卡片上查看。插件使用 `auth.usage`，不替换本地已有的 Claude/Codex 供应商，不提供模型，因此不应作为推理供应商使用。

独立查询所有账号（即使还没有导入 Magpie）：

```sh
node cli.mjs quota
node cli.mjs quota codex
unset CLIPROXY_MANAGEMENT_KEY
```

独立命令逐个查询账号，返回 `used`（已用百分比）、`remainingPercent`（剩余百分比）及存在时的 `resetsAt`。任意账号失败会显示该账号的 `error`，并使程序返回非零退出码，其余账号仍会继续查询。可通过环境变量 `CLIPROXY_API_VERSION=v0` 或 `v8` 强制接口版本，通过 `CLIPROXY_ALLOW_INSECURE=1` 明确允许远程 HTTP。

## 3. 支持的数据

| 供应商 | 数据 |
| --- | --- |
| Claude | 5 小时、7 天、上游返回的各模型 7 天额度（如 Opus、Sonnet、Fable）；套餐仅在返回时显示 |
| Codex | 5 小时、7 天、其他实际返回的窗口（含月额度）、代码审查和其他独立窗口；套餐、credits 余额（存在时） |

Magpie 的 `windows[].used` 是已用百分比。缺失值不会被当作 0；超过 100 的已用值保留。插件不会把 Claude 与 Codex 的额度相加，也不会把不同套餐的账号剩余百分比当作可比较的总额度。Claude 的额外付费用量、Codex 的付费重置次数与重置操作不在这个版本的实现范围内。

## 4. 技术设计

```text
magpie auth.usage(getAuth)
    -> GET CLIProxyAPI account list
    -> select exact provider and stable credential id
    -> POST CLIProxyAPI authenticated api-call
        -> Claude OAuth usage or Codex wham/usage (GET)
    <- usage windows and reset times
    <- magpie normalized usage data
```

| 接口版本 | 账号列表 | 额度转发 |
| --- | --- | --- |
| v8 | GET /v8/management/credentials | POST /v8/management/requests/api-call |
| v0 | GET /v0/management/auth-files | POST /v0/management/api-call |

Auto 模式仅在 v8 账号列表返回 404、405、501 时回退 v0，不因 401/403 而切换接口。CLIProxyAPI 在服务端将 `$TOKEN$` 替换为对应凭据的 token。插件只允许两种固定的供应商额度 URL，不调用凭据下载、修改、重置、推理接口。请求超时为每个管理请求 8 秒，拒绝 HTTP 重定向。上游返回的 HTTP 状态与管理接口自身的 HTTP 状态分别处理。管理密钥由 Magpie 的本地插件登录存储保存，属于高权限密钥；不能当作只读密钥对待。

## 5. 测试和限制

```sh
npm test
```

自动测试覆盖环境密钥的目标地址校验，以及本地模拟 HTTP 服务、v8/v0、账号隔离、百分比及重置时间、权限拒绝、损坏响应、禁用账号、批量导入钩子以及拒绝模型请求。

开发环境没有 Magpie、Bun 或真实 CLIProxyAPI 登录凭据。因此尚未对真实 Magpie 宿主、图形界面、真实供应商接口进行端到端测试。Magpie 官方文档的提供商插件示例使用 v0.1.676，批量导入功能来自当前源码；旧版是否支持只查询额度且无模型的供应商需要实际确认。若原生卡片没有显示，先使用 `node cli.mjs quota` 验证上游管理接口，随后检查 Magpie 版本及 `magpie plugin --json`。Claude/Codex 的额度 URL 并非面向第三方承诺稳定的公开 API；上游变化或 OAuth 权限不足可能造成查询失败。插件不会通过消耗模型额度来测试接口。

## 6. 参考资料

- Magpie. “Writing a Plugin.” *Magpie Docs*, https://usemagpie.ai/docs/plugins. Accessed 1 Dec. 2026.
- Magpie. “Quota Left on Every Subscription and Key.” *Magpie Docs*, https://usemagpie.ai/docs/quota. Accessed 1 Dec. 2026.
- CLIProxyAPI. “Management API v8.” *CLIProxyAPI Documentation*, https://help.router-for.me/management/apiv8. Accessed 1 Dec. 2026.
- CLIProxyAPI. “Management API.” *CLIProxyAPI Documentation*, https://help.router-for.me/management/api. Accessed 1 Dec. 2026.
- yetone. “host.js.” *Magpie*, GitHub, https://github.com/yetone/magpie/blob/main/internal/plugin/host.js. Accessed 1 Dec. 2026.
- murasame612. “CLIProxy Pool Watch.” *GitHub*, https://github.com/murasame612/CLIProxyPoolWidget. Accessed 1 Dec. 2026.
