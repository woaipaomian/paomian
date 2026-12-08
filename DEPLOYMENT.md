# paomian 部署文档

> 适用项目：DeepSeek 聊天 Web 应用（`server.js` + `index.html`）  
> 部署类型：FunctionWeb（Node.js 20）  
> 部署方式：Trae Deployment 插件自带的 `trae-deploy` CLI  
> 本文档不保存真实 API Key，示例中的密钥均为占位符。

## 1. 当前部署信息

以下为本次部署时的记录，后续操作前应通过 `sites get` 和 `deployments list` 复核。

| 项目 | 值 |
|---|---|
| Site 名称 | `paomian` |
| Site ID | `37njie6lxkqkar42v3f` |
| 访问地址 | `https://37njie6lxkqkar42v3f.traesite.cn` |
| 可见性 | `private`（仅自己可见，需要登录） |
| 当前成功 Deployment | `dep_6b11a44bb4612521e5fd3fe3` |
| 运行时 | Node.js 20 |
| 服务端口 | `8000` |
| 默认资源 | 1 CPU / 2 GiB，最多 10 个实例 |
| 日志文件 | 实例内的 `/tmp/chat_log.json`，不是持久化存储 |

首次部署 `dep_6b11a3876772816c05b168c2` 因端口不匹配失败：应用监听 `3001`，平台健康检查访问 `8000`。修正默认端口并注入 `PORT=8000` 后，第二次部署成功。

## 2. 部署原理

部署后，应用不是运行在本地电脑，而是上传到云端 Function Web 运行时：

1. 本地准备源码目录、构建脚本、启动脚本和执行配置。
2. CLI 校验源码并上传，平台执行 `build.sh`。
3. 构建产物写入 `dist/`。
4. 平台在 `dist/` 中执行 `run.sh`，启动 Node.js 服务。
5. 平台对 `runtime.port` 配置的端口做健康检查。
6. 健康检查通过后发布 URL。

站点显示“在线”表示服务可访问，不代表有一个进程永远常驻。该运行时按需启动实例，空闲后可能回收，再次访问时可能冷启动。

本地电脑关机不会影响已部署服务；但只要站点仍有效，访问线上服务仍可能使用部署配置中的 DeepSeek API Key。

## 3. 前置条件

- 使用支持部署的 Trae 外部账号；字节内部账号可能返回 `UNSUPPORTED_USER_SCOPE`。
- 在有效的 Trae 会话中操作。CLI 依赖 Trae 注入的登录凭证和项目上下文，不是可脱离 Trae 任意使用的通用部署工具。
- 项目兼容 Node.js 20。
- 服务必须监听 `0.0.0.0`，不能只监听 `127.0.0.1` 或 `localhost`。
- 服务必须前台运行，不能 daemon 化；启动失败时应以非零状态退出。
- 真实端口必须与 `runtime.port` 完全一致。
- 不在源码、Git 历史或上传目录中保存 API Key、`.env` 或其他凭证。
- 本项目无第三方 npm 依赖，不需要上传 `node_modules`，也不需要执行 `npm install`。

## 4. 项目必须具备的文件

```text
paomian/
├── server.js          # Node.js HTTP 服务
├── index.html         # 聊天页面
├── package.json       # 项目元数据
└── chat_log.json      # 可选：本地历史数据，不建议上传
```

建议的 `package.json`：

```json
{
  "name": "paomian",
  "version": "1.0.0",
  "description": "DeepSeek chat web app",
  "main": "server.js",
  "scripts": {
    "start": "node server.js"
  },
  "engines": {
    "node": ">=20"
  }
}
```

建议将以下内容加入 `.gitignore`：

```gitignore
node_modules/
dist/
.env
*.log
chat_log.json
```

## 5. 部署前必须完成的代码调整

### 5.1 API Key 只从环境变量读取

不要在 `server.js` 中保留任何真实 Key：

```js
const API_KEY = process.env.DEEPSEEK_API_KEY;
```

建议在调用 DeepSeek 前检查：

```js
if (!API_KEY) {
  throw new Error("未配置 DEEPSEEK_API_KEY 环境变量");
}
```

实际项目中应让该错误进入现有的错误响应流程，避免进程异常退出。

### 5.2 端口与监听地址

```js
const PORT = Number(process.env.PORT) || 8000;

server.listen(PORT, "0.0.0.0", () => {
  console.log(`已启动: http://localhost:${PORT}`);
});
```

执行配置同时注入 `PORT=8000`，避免仅依赖代码默认值。

### 5.3 运行时写入目录

部署后的应用目录应视为不可写。日志目录使用环境变量：

```js
const LOG_DIR = process.env.LOG_DIR || __dirname;
```

部署配置中设置 `LOG_DIR=/tmp`。写文件前创建目录：

```js
fs.mkdirSync(LOG_DIR, { recursive: true });
```

注意：`/tmp` 是实例本地临时目录。实例回收后数据可能丢失，多实例之间也不共享。若需要长期保留聊天记录，应改用数据库、对象存储或其他外部持久化服务。

## 6. CLI 路径与通用变量

本文档使用本次环境中的 CLI 路径。插件升级后，版本目录可能变化，应按实际安装路径调整。

```bash
CLI="/data/user/plugins/trae-remote-official/deployment/0.0.43/skills/deployment/scripts/trae-deploy"
SITE_ID="37njie6lxkqkar42v3f"
```

检查 CLI 和部署上下文：

```bash
sh "$CLI" --help
sh "$CLI" check
```

`check` 返回 `ok: true` 才能继续。不要根据终端里的进度文字判断部署状态，应读取 CLI 输出的 JSON。

## 7. 准备部署源目录

在真实项目中完成代码修复后，再复制到新的临时目录。不要直接修改临时副本来代替修改真实项目。

以下命令适用于 Linux/macOS 或 Trae 的类 Unix 终端：

```bash
SOURCE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/trae-deploy.XXXXXX")"
cp server.js index.html package.json "$SOURCE_DIR/"
```

不要复制以下内容：

- `.git/`
- `node_modules/`
- `.env`、凭证文件
- 本地日志、`chat_log.json`
- 测试输出、覆盖率、缓存
- 与本次部署无关的文件

### 7.1 新建 `build.sh`

在 `$SOURCE_DIR/build.sh` 写入：

```sh
#!/bin/sh
set -eu
mkdir -p dist
cp server.js index.html package.json run.sh dist/
chmod 755 dist/run.sh
```

该脚本必须是 POSIX `sh`，不要使用 Bash 数组、`[[ ]]` 或 `pipefail`。

### 7.2 新建 `run.sh`

在 `$SOURCE_DIR/run.sh` 写入：

```sh
#!/bin/sh
set -eu
exec node server.js
```

赋予执行权限并检查语法：

```bash
chmod 755 "$SOURCE_DIR/build.sh" "$SOURCE_DIR/run.sh"
sh -n "$SOURCE_DIR/build.sh"
sh -n "$SOURCE_DIR/run.sh"
```

最终临时目录应为：

```text
<临时目录>/
├── build.sh
├── run.sh
├── server.js
├── index.html
└── package.json
```

## 8. 编写执行配置

执行配置放在系统临时目录，不要放进项目或 Git 仓库。

推荐用隐藏输入读取新 Key，避免 Key 出现在命令历史中：

```bash
read -rsp "请输入新的 DeepSeek API Key: " DEEPSEEK_API_KEY
echo
EXECUTION_CONFIG="${SOURCE_DIR}.execution-config.json"
```

生成配置文件：

```bash
cat > "$EXECUTION_CONFIG" <<EOF
{
  "schema_version": 1,
  "build": {
    "runtime_key": "nodejs20",
    "build_script": "build.sh",
    "output_dir": "dist",
    "environment": {},
    "timeout_seconds": 3600
  },
  "runtime": {
    "runtime_key": "nodejs20",
    "start_script": "run.sh",
    "port": 8000,
    "environment": {
      "DEEPSEEK_API_KEY": "${DEEPSEEK_API_KEY}",
      "LOG_DIR": "/tmp",
      "PORT": "8000"
    }
  }
}
EOF
unset DEEPSEEK_API_KEY
```

配置字段说明：

| 字段 | 作用 |
|---|---|
| `build_script` | 平台构建时执行的脚本 |
| `output_dir` | 构建产物目录，也是运行时工作目录 |
| `start_script` | 平台启动服务的脚本 |
| `runtime.port` | 平台健康检查和路由使用的端口 |
| `runtime.environment` | 注入服务进程的环境变量 |

部署完成后删除临时配置和源码目录：

```bash
rm -f "$EXECUTION_CONFIG"
rm -rf "$SOURCE_DIR"
```

注意：删除本地临时文件不会删除平台已保存的部署配置。若 Key 曾泄露，必须在 DeepSeek 控制台吊销并轮换。

## 9. 首次部署

### 9.1 预检并列出现有 Site

```bash
sh "$CLI" check
sh "$CLI" sites list
```

如果已有同项目 Site，先核对其名称、描述和源码位置，避免覆盖其他应用：

```bash
sh "$CLI" sites get --site-id "$SITE_ID"
```

### 9.2 没有现有 Site 时创建

```bash
sh "$CLI" sites create \
  --name paomian \
  --description "DeepSeek chat web app; source: paomian; entrypoint: server.js; FunctionWeb Node.js 20" \
  --access-policy private
```

可选可见性：

- `private`：仅自己可见，需登录，推荐默认使用。
- `public`：所有人可见。公开后任何访问者都可能通过聊天功能消耗 DeepSeek 额度，开启前必须确认。

创建成功后，从返回 JSON 中记录 Site ID，不要凭名称猜测。

### 9.3 确认没有进行中的部署

```bash
sh "$CLI" deployments list --site-id "$SITE_ID"
```

同一 Site 有活动部署时，不要重复创建；先等待、查询或按需取消。

### 9.4 创建部署

```bash
sh "$CLI" deployments create \
  --site-id "$SITE_ID" \
  --type function-web \
  --source-dir "$SOURCE_DIR" \
  --execution-config "$EXECUTION_CONFIG" \
  --title "Deploy paomian DeepSeek chat app" \
  --description "Deploy server.js and index.html; Node.js 20; port 8000; logs in /tmp"
```

从返回 JSON 中记录 `deployment_id`：

```bash
DEPLOYMENT_ID="<替换为实际 Deployment ID>"
```

### 9.5 等待终态

```bash
sh "$CLI" deployments wait \
  --deployment-id "$DEPLOYMENT_ID" \
  --timeout-seconds 300
```

只有返回成功终态后才能认定部署完成。超时但仍在运行时，可继续执行同一 `wait` 命令，不要重复创建部署。

## 10. 重新部署

修改代码或环境变量后，不要修改旧的临时目录反复上传，应按以下顺序执行：

1. 修改真实项目。
2. 重新检查端口、Key、启动脚本和写入路径。
3. 新建临时源目录并复制最新文件。
4. 生成新的执行配置。
5. 确认没有活动部署。
6. 创建新的 Deployment。
7. 等待成功终态。
8. 删除本地临时文件。

`deployments retry` 只适用于平台标记为可重试、且源码与执行配置均未变化的失败部署。只要修改了代码或配置，就必须创建新 Deployment。

## 11. 部署后验证

```bash
sh "$CLI" sites get --site-id "$SITE_ID"
sh "$CLI" deployments list --site-id "$SITE_ID"
sh "$CLI" logs runtime --site-id "$SITE_ID" --limit 50
```

正常启动日志应包含：

```text
已启动: http://localhost:8000
对话记录将保存到: /tmp/chat_log.json
```

私有站点在浏览器中需要登录。未登录请求返回 `login_required` 或跳转登录页是正常访问控制，不是应用启动失败。

功能验证应由站点所有者在已登录浏览器中完成：

1. 打开站点。
2. 发送一条测试消息。
3. 检查是否收到 DeepSeek 响应。
4. 检查页面是否按预期保存和展示历史记录。
5. 在 DeepSeek 控制台核对用量，确认调用时间和消耗符合预期。

## 12. 日常运维命令

### 查看部署详情

```bash
sh "$CLI" deployments get --deployment-id "$DEPLOYMENT_ID"
```

### 构建日志

```bash
sh "$CLI" logs build --deployment-id "$DEPLOYMENT_ID"
```

### 发布日志

```bash
sh "$CLI" logs deploy --deployment-id "$DEPLOYMENT_ID"
```

### 运行日志

```bash
# 最近 50 条
sh "$CLI" logs runtime --site-id "$SITE_ID" --limit 50

# 只看错误输出
sh "$CLI" logs runtime --site-id "$SITE_ID" --stream stderr --limit 50

# 按关键词检索
sh "$CLI" logs runtime --site-id "$SITE_ID" --keyword "已启动" --limit 50

# 按毫秒时间范围检索
sh "$CLI" logs runtime \
  --site-id "$SITE_ID" \
  --start-time-ms <开始时间毫秒> \
  --end-time-ms <结束时间毫秒> \
  --limit 50
```

### 修改可见性

```bash
# 改为所有人可见：公开前确认额度和滥用风险
sh "$CLI" sites update-config --site-id "$SITE_ID" --access-policy public

# 改回仅自己可见
sh "$CLI" sites update-config --site-id "$SITE_ID" --access-policy private
```

### 取消活动部署

仅当返回状态表明部署处于活动且可取消阶段时执行：

```bash
sh "$CLI" deployments cancel --deployment-id "$DEPLOYMENT_ID"
sh "$CLI" deployments get --deployment-id "$DEPLOYMENT_ID"
```

### 回滚

先通过 `deployments list` 找到历史成功部署，确认目标后再执行：

```bash
sh "$CLI" deployments rollback \
  --site-id "$SITE_ID" \
  --deployment-id "<历史成功 Deployment ID>"
```

回滚会生成新的部署任务，应继续等待并检查终态。

## 13. 故障排查

| 现象/错误 | 原因 | 处理 |
|---|---|---|
| `UNSUPPORTED_USER_SCOPE` | 当前账号范围不支持部署 | 改用外部账号后重试 |
| `MISSING_RUNTIME_CONTEXT` / `INVALID_RUNTIME_CONTEXT` | 当前会话缺少部署上下文 | 新建支持的 Trae 会话 |
| `SOURCE_DIR_OUTSIDE_TEMP` | 源目录不在系统临时目录 | 用 `mktemp -d` 重新创建并复制 |
| 启动超时，平台探测 `*:8000` | 应用实际端口与 `runtime.port` 不一致 | 检查 `PORT`、监听地址和启动脚本 |
| 日志显示 `localhost:3001`，平台检查 `8000` | 使用了旧默认端口 | 设置 `PORT=8000`，默认端口也改为 `8000` |
| 返回“未配置 DEEPSEEK_API_KEY” | 运行时环境变量缺失 | 修正执行配置后新建部署 |
| `MODULE_NOT_FOUND` | 新增依赖未在远端正确安装/打包 | 添加 package/lock 文件，在构建阶段安装生产依赖；不要上传本地 `node_modules` |
| 部署时检测到凭证 | 源码或配置包中有明文密钥 | 从真实项目移除，换用运行时环境变量，并吊销已暴露 Key |
| 页面要求登录 | Site 为 `private` | 使用所有者账号登录，或明确改为 `public` |
| 历史聊天记录消失 | `/tmp` 非持久化，实例可能回收 | 接入外部持久化存储 |
| 不同请求看到不同历史 | 多实例各自使用本地 `/tmp` | 使用共享数据库/存储 |
| 首次访问较慢 | 实例冷启动 | 属按需运行特性；如需常驻应改用自有服务器或支持常驻的服务 |

排查失败时，先记录：Site ID、Deployment ID、失败阶段、错误码和对应日志，不要不带修改地反复重试。

## 14. API Key 安全与用量核对

### 14.1 Key 的实际存放位置

本部署方案中，Key 不在源码包中，而是通过 `execution_config.runtime.environment.DEEPSEEK_API_KEY` 注入平台运行时。平台会保存部署配置，因此能访问对应 Trae 项目/会话的人员可能看到该配置。

本地临时执行配置上传后应及时删除，但这不会使平台保存的旧 Key 失效。

### 14.2 何时会消耗 DeepSeek 额度

- 静态页面访问、健康检查本身不应调用 DeepSeek。
- 用户发送聊天消息时，服务端使用该 Key 请求 DeepSeek，会产生消耗。
- 如果前端在页面加载时自动发送消息，平台截图、预览或仅打开页面也可能产生消耗。
- 私有站点可阻止未登录访问者，但不能阻止所有者本人或平台内部预览流程加载页面。

若发现异常用量，应在 DeepSeek 控制台按调用时间核对：部署时间、平台截图时间、本人访问时间是否吻合。沙箱或部署平台无法代替 DeepSeek 控制台提供账号级调用明细。

### 14.3 Key 泄露后的处理顺序

1. 立即在 DeepSeek 控制台吊销旧 Key。
2. 检查用量和账单，确认是否存在异常调用。
3. 创建新 Key。
4. 确认源码、Git 历史、备份、聊天记录和公开仓库中均无真实 Key。
5. 用新 Key 创建新部署。
6. 再次核对用量。

仅修改代码、删除本地文件或重新部署，都不能让已经泄露的旧 Key 失效。

## 15. 停止服务或删除 Site

若不再使用线上服务，可删除整个 Site：

```bash
sh "$CLI" sites delete --site-id "$SITE_ID"
```

此操作会影响线上访问和站点相关记录，执行前应确认：

- 已备份需要的代码和数据。
- 不再需要当前 URL。
- 已了解历史聊天记录是否仍需保留。
- 若目的是阻止旧 Key 被继续使用，仍必须同时在 DeepSeek 控制台吊销旧 Key。

## 16. 上线检查清单

- [ ] `server.js` 中无真实 API Key。
- [ ] Git 历史和上传目录中无真实 API Key。
- [ ] 监听地址为 `0.0.0.0`。
- [ ] 实际端口与 `runtime.port` 都是 `8000`。
- [ ] `build.sh`、`run.sh` 通过 `sh -n` 检查。
- [ ] `run.sh` 前台执行并传递退出状态。
- [ ] 日志写入 `/tmp`，并理解其非持久化限制。
- [ ] 已创建新的临时源目录，未复制 `.git`、`.env`、`node_modules` 和本地日志。
- [ ] `check` 返回成功。
- [ ] 已选择正确 Site，且没有活动部署。
- [ ] 默认使用 `private`；公开前已评估 API 额度消耗风险。
- [ ] 部署返回成功终态后才发布 URL。
- [ ] 已清理本地临时配置和源码目录。
- [ ] 旧 Key 若曾暴露，已在 DeepSeek 控制台吊销。
