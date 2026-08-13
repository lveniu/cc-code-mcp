# kb_system 接入 Code Analysis MCP 指南

## 1. 目标与适用范围

本文面向 `kb_system` 接入开发人员。完成接入后，`kb_system` 可以通过标准 MCP 协议选择已注册代码项目、检查项目分析条件、发起只读代码分析，并将返回的完整 Markdown 报告交给知识库入库流程。

第一阶段只支持代码和日志的只读分析。服务端可以按项目在每次分析前执行 `svn update`，但不支持修改源码、构建、启动、部署、热更新、Git或SVN提交。

## 2. 当前部署信息

| 项目 | 当前值 |
| --- | --- |
| 传输协议 | MCP Streamable HTTP |
| MCP端点 | `http://127.0.0.1:3100/mcp` |
| 健康检查 | `http://127.0.0.1:3100/healthz` |
| 字符编码 | UTF-8 |
| 认证 | 本机回环部署暂不需要Token |
| 服务端项目超时 | `600000` 毫秒 |
| 建议客户端超时 | `660000` 毫秒 |

当前地址只允许同一台Windows机器上的程序访问。`kb_system` 如果部署在其他机器，参见“远程接入”一节。

## 3. 调用关系

```text
用户问题
  -> kb_system
  -> MCP Client
  -> Code Analysis MCP
  -> 根据repo_path选择项目
  -> 在项目根目录启动claude -p
  -> 项目Agent和SKILL完成只读分析
  -> MCP返回完整Markdown
  -> kb_system入库
```

MCP层不解析 `MODULE.md`、Agent、SKILL或报告正文。Agent和SKILL由各项目维护，MCP负责项目选择、进程管理、超时、并发和Markdown透传。

## 4. 接入流程

### 4.1 检查服务

接入程序启动或发起分析前，可以访问：

```http
GET http://127.0.0.1:3100/healthz
```

正常响应：

```json
{
  "status": "ok",
  "service": "code-analysis-mcp"
}
```

健康检查只证明HTTP服务可访问，不代表某个项目的Agent和SKILL完整。

### 4.2 建立MCP连接

使用支持Streamable HTTP的MCP Client连接：

```text
http://127.0.0.1:3100/mcp
```

客户端必须完成标准MCP初始化和能力协商，不要直接模拟普通REST请求调用工具。

### 4.3 获取项目列表

调用 `list_projects`，获取服务端允许访问的项目及精确 `repo_path`。不要由客户端猜测、拼接或自由传入服务器目录。

### 4.4 检查目标项目

在正式分析前调用 `inspect_repository`：

```json
{
  "repo_path": "D:/server05/trunk2"
}
```

该工具检查项目目录、Agent和SKILL是否可用，不启动Claude Code。`MODULE.md` 缺失只会产生警告；是否必须提供由目标项目决定。

### 4.5 发起代码分析

调用 `analyze_codebase`：

```json
{
  "repo_path": "D:/server05/trunk2",
  "question": "分析错误码11050的定义、触发位置和调用链",
  "mode": "analyze"
}
```

第一阶段 `mode` 固定为 `analyze`。启用项目SVN同步时，每次调用会先更新对应工作副本，再启动独立的无持久化Claude Code进程；不会与其他项目或其他问题共享会话上下文。

## 5. MCP工具

| 工具 | 用途 | 是否启动Claude Code |
| --- | --- | --- |
| `list_projects` | 列出允许访问的项目和精确根目录 | 否 |
| `inspect_repository` | 检查项目、Agent、SKILL和超时配置 | 否 |
| `analyze_codebase` | 执行只读分析并返回完整Markdown | 是 |

推荐调用顺序：

```text
list_projects
  -> inspect_repository
  -> analyze_codebase
```

项目列表可缓存，但服务重启或项目配置更新后应重新获取。正式分析时服务端仍会重新校验项目路径、Agent和SKILL。

## 6. Markdown结果处理

成功结果使用标准MCP工具结果，Markdown位于文本内容块中：

```json
{
  "content": [
    {
      "type": "text",
      "text": "# 分析报告\n\n完整Markdown正文……"
    }
  ]
}
```

`kb_system` 应拼接全部 `type=text` 的内容块，并将结果原样交给现有Markdown入库流程：

```javascript
const markdown = result.content
  .filter((item) => item.type === "text")
  .map((item) => item.text)
  .join("\n");
```

不要在MCP接入层二次改写报告结构。源码证据、警告、验证边界和结论格式由项目Agent及SKILL负责。

## 7. Node.js接入示例

安装MCP客户端：

```powershell
npm install @modelcontextprotocol/client
```

接入代码：

```javascript
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";

const client = new Client({
  name: "kb-system",
  version: "1.0.0",
});

const transport = new StreamableHTTPClientTransport(
  new URL("http://127.0.0.1:3100/mcp"),
);

function extractText(result) {
  return result.content
    .filter((item) => item.type === "text")
    .map((item) => item.text)
    .join("\n");
}

function requireSuccess(toolName, result) {
  const text = extractText(result);
  if (result.isError === true) {
    const code = text.match(/^错误码：([A-Z_]+)/m)?.[1]
      ?? "UNKNOWN_TOOL_ERROR";
    throw new Error(`${toolName} failed [${code}]\n${text}`);
  }
  return text;
}

try {
  await client.connect(transport);

  const projects = await client.callTool({
    name: "list_projects",
    arguments: {},
  });
  requireSuccess("list_projects", projects);

  const inspection = await client.callTool({
    name: "inspect_repository",
    arguments: {
      repo_path: "D:/server05/trunk2",
    },
  });
  requireSuccess("inspect_repository", inspection);

  const analysis = await client.callTool(
    {
      name: "analyze_codebase",
      arguments: {
        repo_path: "D:/server05/trunk2",
        question: "分析错误码11050的定义、触发位置和调用链",
        mode: "analyze",
      },
    },
    {
      timeout: 660000,
    },
  );

  const markdown = requireSuccess("analyze_codebase", analysis);
  await saveMarkdownReport(markdown);
} finally {
  await client.close();
}
```

仓库中已提供可运行示例，也可以执行：

```powershell
npm run example:kb -- "D:/server05/trunk2" "分析错误码11050的定义、触发位置和调用链"
```

示例将完整Markdown写到stdout，将项目列表和检查信息写到stderr。

## 8. 错误处理

业务错误通过MCP工具结果返回：

```json
{
  "isError": true,
  "content": [
    {
      "type": "text",
      "text": "错误码：REPOSITORY_NOT_ALLOWED\n错误：……\n建议：……"
    }
  ]
}
```

稳定错误码：

| 错误码 | 场景 | kb_system建议 |
| --- | --- | --- |
| `INVALID_ARGUMENT` | 参数或路径格式错误 | 修正请求，不自动重试 |
| `REPOSITORY_NOT_FOUND` | 已登记目录不存在或不可访问 | 通知项目维护者 |
| `REPOSITORY_NOT_ALLOWED` | 未登记项目或路径不是精确根目录 | 重新调用 `list_projects` |
| `AGENT_NOT_FOUND` | 项目Agent缺失 | 通知项目维护者 |
| `SKILL_NOT_FOUND` | 项目SKILL缺失 | 通知项目维护者 |
| `SVN_NOT_FOUND` | 服务端SVN客户端无法启动 | 通知MCP维护者 |
| `SVN_UPDATE_FAILED` | SVN更新失败、超时、认证失败或工作副本异常 | 通知项目维护者检查工作副本 |
| `CLAUDE_NOT_FOUND` | Claude Code无法启动 | 通知MCP维护者 |
| `CLAUDE_UPSTREAM_BUSY` | Claude上游模型返回HTTP 529容量过载 | 间隔数分钟后有限重试，不检查Agent或SKILL |
| `TOOL_TIMEOUT` | 排队或分析超时 | 最多重试一次，避免无限重试 |
| `RESULT_TOO_LARGE` | Markdown超过响应上限 | 缩小问题范围后重试 |
| `REQUEST_CANCELLED` | 客户端取消请求 | 按用户取消处理 |
| `ANALYSIS_FAILED` | Claude Code失败或没有有效输出 | 记录请求上下文并通知维护者 |

协议错误、网络错误和客户端SDK超时会以异常形式抛出，与 `result.isError` 的业务错误分开处理。

## 9. 超时与取消

- 当前项目服务端分析超时为600秒。
- `kb_system` 客户端建议配置660秒，给MCP响应传输和清理保留60秒。
- 健康检查建议使用5秒超时。
- `list_projects` 和 `inspect_repository` 建议使用30秒以内超时。
- 用户取消请求时，客户端应取消MCP调用；服务端会终止对应的Claude Code进程树。
- 不要无限自动重试分析请求。

## 10. 多项目接入

一个MCP服务支持多个项目。每个项目由服务端登记以下内容：

```yaml
projects:
  project_id:
    name: 项目显示名称
    code: project-code
    root: D:/absolute/project/root
    agent: project-agent-name
    skill: project-skill-name
    allowed_dirs:
      - src
      - config/app
    allowed_files:
      - AGENTS.md
      - CLAUDE.md
    exclude_dirs:
      - .svn
      - generated/cache
    svn:
      update_before_analysis: true
      executable: svn
      username: svn-reader
      expected_url: https://svn.example.internal/project/trunk
      update_paths:
        - src
        - config/app
        - AGENTS.md
      conflict_policy: server_wins
      ignore_externals: true
      timeout_ms: 120000
    timeout_ms: 600000
    max_concurrency: 2
```

新增项目后，`kb_system` 无需修改工具调用协议，只需重新调用 `list_projects` 获取新的精确 `repo_path`。

客户端不能指定Agent、SKILL、SVN账号、SVN更新路径、白名单或过滤目录，防止绕过服务端项目边界。`repo_path` 必须精确等于已登记项目根目录；相对路径、子目录和未登记目录都会被拒绝。`root` 是本地工作副本，`expected_url` 用于防止指向错误仓库。SVN密码不得写入配置；应由服务账号的SVN认证缓存管理。

## 11. 与早期接入要求的差异

当前实现采用双方后续确认的“完整Markdown报告”协议，与早期结构化结果草案存在以下差异：

| 早期草案 | 当前实现 |
| --- | --- |
| MCP内部直接完成代码检索和结构分析 | MCP在项目根目录调用 `claude -p`，由项目Agent和SKILL分析 |
| 返回 `answer`、`sources`、`verification` 等结构化JSON字段 | 返回一个或多个MCP文本内容块，正文为完整Markdown |
| MCP维护独立持久化代码索引 | 当前MCP不维护索引，项目自己的 `MODULE.md` 仅由Agent或SKILL决定是否使用 |
| MCP验证每条源码证据 | 证据准确性由项目Agent和SKILL负责，MCP只透传报告 |

因此，`kb_system` 当前应按完整Markdown入库，不应等待 `answer` 或 `sources` 等结构化字段。若以后需要字段化检索，应新增协议版本或新工具，不要改变现有 `analyze_codebase` 的返回语义。

## 12. 安全边界

- 默认只监听 `127.0.0.1`。
- 只允许访问服务端登记的项目根目录。
- 用户问题通过stdin传给Claude Code，不拼接到Shell命令。
- 每个请求使用独立、无持久化Claude会话。
- 启用时，每次分析前在项目并发锁内只更新 `svn.update_paths`；不会默认更新整个工作副本，更新失败也不会继续分析旧代码。
- `conflict_policy: server_wins` 会先清除更新路径中的本地修改、添加项、未版本化项和忽略项，再执行更新；这是不可恢复的服务器优先策略。
- `allowed_dirs`、`allowed_files` 组成分析白名单；二者都为空时允许整个项目。
- `exclude_dirs` 优先于白名单。三类配置都是提示级过滤，不删除工作副本内容，也不改变SVN sparse depth。
- MCP限制问题长度、请求体大小、输出大小、项目并发和全局并发。
- Claude Code的stderr不会返回给客户端。
- 第一阶段不提供项目修改、构建、运行、部署或提交工具。

只读提示不是操作系统级沙箱。项目Agent可用工具和权限仍由项目Claude配置决定，因此项目维护者必须审查Agent、SKILL及Claude用户级配置。

## 13. 远程接入

当前回环地址不能供另一台机器直接访问。如果 `kb_system` 与MCP不在同一台机器，需要完成以下改造：

1. MCP改为监听非回环地址。
2. 配置 `server.auth_token_env`，Token只通过环境变量注入。
3. 在反向代理或内部网关启用HTTPS。
4. 限制允许访问的来源和网络范围。
5. `kb_system` 使用 `Authorization: Bearer <token>` 访问。
6. 不在配置文件、日志或接入文档中保存Token值。

不要直接将无认证的3100端口暴露到局域网或公网。

## 13. 服务端耗时定位

服务端通过同一个 `request_id` 关联 `analysis_queue_acquired`、`svn_*`、`claude_spawned`、`claude_first_output`、`analysis_completed` 或 `analysis_failed`。接入方排查慢请求时，应区分项目/全局排队、SVN五个子阶段、Claude首输出和Claude总耗时，不要只使用单个总耗时判断瓶颈。

客户端超时或主动取消后，服务端会终止Linux独立进程组，并记录 `process_tree_terminated`。该事件用于确认Claude包装脚本及其子进程均已进入终止流程。日志不包含问题正文、报告正文、密码或Token。

## 14. 接入验收清单

- [ ] 健康检查返回 `status=ok`。
- [ ] MCP初始化和能力协商成功。
- [ ] `tools/list` 能发现 `list_projects`、`inspect_repository`、`analyze_codebase`。
- [ ] `list_projects` 返回目标项目的精确 `repo_path`。
- [ ] `inspect_repository` 确认目标项目、Agent和SKILL可用。
- [ ] 中文问题可以正常提交。
- [ ] `analyze_codebase` 返回非空Markdown报告。
- [ ] `kb_system` 原样保存完整Markdown，没有截断或二次改写。
- [ ] 非法项目路径返回 `REPOSITORY_NOT_ALLOWED`。
- [ ] 超时和取消能被客户端正确识别。
- [ ] 两个项目或两个并发请求之间不会串上下文。
- [ ] 分析请求没有修改目标项目文件。

完成以上检查后，即可开始第一阶段联调。
