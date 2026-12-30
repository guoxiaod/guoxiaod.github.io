---
title: "第 8 课：MCP、Skills、Code Mode、工具扩展与审批"
layout: default
permalink: /rakazo/08-tools-mcp-skills.html
---

# **第八课：MCP、Skills、工具扩展与审批机制**

[上一篇：第 7 课](/rakazo/07-realtime.html) | [课程目录](/rakazo/) | [下一篇：第 9 课](/rakazo/09-multi-tenant-security.html)

> 源码版本：[`74b5350a`](https://github.com/elie222/rakazo/tree/74b5350a1f6db16e5d8b495fa7d510e21c377929)。建议学习：120 分钟。流程图和代码摘录省略部分异常/权限分支；实验用于独立测试环境。

前面第三课介绍的是 Agent 如何调用工具。本课研究的是另一层问题：

> 如何让一个通用 Agent 动态获得大量外部能力，并安全地进行调用？

例如，你希望自己的 Agent 能使用天气服务、GitHub、企业 CRM、浏览器、数据库或者自己开发的 API。

## **8.1 Tool、MCP 和 Skill 有什么区别？**

**Tool**

一个具体的可调用能力，如执行命令、查询客户。

**MCP**

发现、描述及调用外部能力的标准协议。

**Skill**

告诉 Agent 如何完成一类工作的指令与资源。

**Code Mode**

使用一段代码组织多个工具调用和结果处理。

Skill 不一定是一个 Tool，它可以告诉 Agent 如何组合多个已有工具完成一项复杂工作。

## **8.2 MCP 数据库结构**

源码：[schema.prisma](https://github.com/elie222/rakazo/blob/74b5350a/packages/db/prisma/schema.prisma?utm_source=chatgpt.com)

实际存在两个重要模型：

| 数据表               | 作用                        |
| ----------------- | ------------------------- |
| `mcp_servers`     | MCP 服务配置、连接方式、所有权、凭证引用及版本 |
| `bot_mcp_servers` | MCP 服务与 Bot、用户之间的授权关联     |

```mermaid
erDiagram
    MCP_SERVER ||--o{ BOT_MCP_SERVER : assigned
    BOT ||--o{ BOT_MCP_SERVER : uses
    MCP_SERVER {
        string id
        string name
        string transport
        string endpoint
        string secretId
        int revision
    }
    BOT_MCP_SERVER {
        string botId
        string serverId
        string userId
        string spaceId
    }
```

这意味着添加了一个 MCP Server，并不等于给所有 Bot 和用户开放了它。

## **8.3 MCP 工具发现流程**

核心源码：

- [mcp/mcp-connector.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/mcp/mcp-connector.ts?utm_source=chatgpt.com)
- [mcp/remote-mcp.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/mcp/remote-mcp.ts?utm_source=chatgpt.com)
- [mcp/mcp-tool-permissions.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/mcp/mcp-tool-permissions.ts?utm_source=chatgpt.com)
- [mcp/sessions/mcp-sessions.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/mcp/sessions/mcp-sessions.ts?utm_source=chatgpt.com)

核心类：

```
class McpConnector implements ConnectorProvider
```

关键函数：

```
discoverTools(context)
```

实际过程：

```
discoverTools()
  ├── 加载当前用户、Bot 可以访问的 MCP Server
  ├── 建立或复用 MCP Session
  ├── session.listTools()
  ├── mcpToolAllowed() 过滤工具
  ├── 生成工具名称及描述
  └── 返回 ConnectorTool[]
```

对于发现的工具，Rakazo 将真实 MCP 调用信息保存到内部路由：

```
route: {
  connectorId: "mcp",
  resourceId: assignment.serverId,
  resourceRevision: assignment.server.revision,
  toolName: tool.name
}
```

模型只需要认识抽象工具，具体应该请求哪一个 MCP Server，由 Rakazo 的执行层决定。

## **8.4 MCP Tool Calling 的实际流程**

```mermaid
sequenceDiagram
    participant R as Run Engine
    participant M as McpConnector
    participant D as PostgreSQL
    participant S as MCP Server
    participant L as LLM
    R->>M: discoverTools
    M->>D: 查询可用 MCP 服务
    M->>S: listTools
    S-->>M: 工具定义
    M-->>R: 已过滤的 ConnectorTool
    R->>L: Prompt + Tools
    L-->>R: Tool Call
    R->>M: 执行指定 Tool
    M->>D: 再次检查授权和连接版本
    M->>S: callTool
    S-->>M: Tool Result
    M-->>R: 标准化结果
    R-->>L: 返回工具结果
```

一个非常重要的设计：**工具发现时验证权限，真正执行之前还会再次验证权限。**

例如 Agent 在上午 9 点获得了某个 CRM 工具，9 点 1 分用户撤销了授权。Agent 不能仅凭之前获得的 Tool Schema 就继续操作 CRM。

`currentMcpAssignment()` 和 `mcpToolAllowed()` 会参与执行时的实时授权。

## **8.5 MCP Session 与无状态调用**

在 [remote-mcp.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/mcp/remote-mcp.ts?utm_source=chatgpt.com) 中，主要函数和类包括：

```
listRemoteMcpTools()
callRemoteMcpTool()
RemoteMcpSessionCache
```

Rakazo 支持远程 HTTP MCP，也支持 stdio 类型的 MCP 接入。

远程工具可以复用有作用域的 MCP Session。该版本的默认 Session 空闲期限为 10 分钟，并且支持 Run 结束后清理。

你之前问过“有没有支持无状态的 MCP 服务”，这里要特别注意：

- Rakazo 可以管理有 Session 的 MCP 连接。
- 也包含针对不携带工具请求 Session ID 的请求模式处理。
- Session 是外部协议及连接层的状态，不等于 Bot 的 Agent 对话上下文。
- MCP 工具可以直接在服务端通过网络调用，不一定需要启动 Boat Sandbox。

## **8.6 有副作用的工具如何处理？**

例如 Agent 需要：

- 修改 CRM 客户数据。
- 创建工单。
- 发送邮件。
- 删除远程资源。

如果系统在外部操作成功之后、保存结果之前崩溃，直接重复调用可能造成问题。

Rakazo 使用 `ExternalEffect` 记录外部操作。

源码：

[packages/adapters/src/runs/lifecycle/run-effects.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runs/lifecycle/run-effects.ts?utm_source=chatgpt.com)

关键函数：

```
recordEffect()
claimEffect()
completeEffect()
uncertainEffectError()
```

数据库重点字段：

```
model ExternalEffect {
  id             String
  spaceId        String
  runId          String
  kind           String
  idempotencyKey String
  status         String
  request        Json
  result         Json?

  @@unique([idempotencyKey])
}
```

简化执行过程：

```mermaid
flowchart TD
    A["模型请求执行工具"] --> B["校验权限与参数"]
    B --> C["记录 ExternalEffect"]
    C --> D{"是否需要用户审批"}
    D -->|是| E["等待审批"]
    E -->|通过| F["认领执行权"]
    D -->|否| F
    F --> G["调用外部服务"]
    G --> H["持久化执行结果"]
    H --> I["Agent 继续执行"]
    G -->|结果不确定| J["错误或恢复流程"]
```

这个流程是副作用与审批机制的概念性归纳；不同类型工具的具体执行分支有所区别，并非所有工具都会等待审批。

**幂等键不能单独保证外部服务绝对只执行一次。** 对方接口是否支持幂等、操作结果是否可确认，仍然非常重要。

## **8.7 Skills 是如何管理的？**

源码：

- [apps/api/src/bots/agent-skills.ts](https://github.com/elie222/rakazo/blob/74b5350a/apps/api/src/bots/agent-skills.ts?utm_source=chatgpt.com)
- [packages/core/src/skills/agent-skill.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/core/src/skills/agent-skill.ts?utm_source=chatgpt.com)
- [packages/adapters/src/integrations/plugin-skill-resources.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/integrations/plugin-skill-resources.ts?utm_source=chatgpt.com)

主要服务：

```
createAgentSkillsService()
```

`agent_skills` 表保存 Skill 的名称、内容、附属文件、来源和所有权。

`resolveSkillContent()`、`parseSkillMd()` 用来处理 Skill 指令内容。

假设你开发一个网站 SEO 审计 Skill，内容可以像这样：

```
# Website SEO Audit

1. 获取目标网站基本信息。
2. 检查页面状态码、Title 和 Description。
3. 检查 JSON-LD 和 robots.txt。
4. 结合检查结果生成问题列表。
5. 按优先级输出修复建议。
```

Skill 告诉 Agent **如何工作**，MCP 或 Computer 工具为 Agent 提供**实际工作能力**。

对于你正在做的 Soarank，这种设计很适合将品牌审计、GEO 分析、竞争对手研究等工作封装成不同 Skill。

## **8.8 Code Mode：让模型组织工具，而不是每一步都调用模型**

源码：

- [docs/code-mode.md](https://github.com/elie222/rakazo/blob/74b5350a/docs/code-mode.md?utm_source=chatgpt.com)
- [runtime/pi/tools/code-mode/code-mode.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runtime/pi/tools/code-mode/code-mode.ts?utm_source=chatgpt.com)

Code Mode 使用受控的 Deno 执行环境，默认关闭。

传统方式：

```
LLM → 查询第1页
LLM → 查询第2页
LLM → 查询第3页
LLM → 对数据进行汇总
```

Code Mode：

```
LLM 生成脚本
    └── 脚本循环调用工具
         ├── 查询第1页
         ├── 查询第2页
         ├── 查询第3页
         └── 汇总数据
LLM 接收汇总结果
```

<div class="rakazo-grid">
  <div class="rakazo-card">
    <strong>直接工具调用</strong>
    <p>模型逐步决定下一次调用</p>
  </div>
  <div class="rakazo-card">
    <strong>Code Mode</strong>
    <p>由脚本处理多次工具调用</p>
  </div>
</div>

对于满足条件的周期 Routine，Rakazo 甚至可以缓存成功的脚本，在后续执行周期中复用脚本，但使用当前的数据、权限和工具配置。

它不是永远复用过去的 Tool Result。

## **8.9 动手实验**

搭建一个只读的测试 MCP Server，提供 `get_weather` 和 `list_tasks` 两个工具，然后：

1. 添加 MCP Server。
2. 将其分配给测试 Bot。
3. 观察模型如何发现并调用工具。
4. 撤销其中一个工具的权限后重新执行。
5. 验证不使用 Computer 工具时沙箱是否仍然保持休眠。

源码测试：

```
pnpm exec vitest run \
  packages/adapters/src/mcp/mcp-connector.test.ts \
  packages/adapters/src/mcp/remote-mcp.test.ts \
  packages/adapters/src/runs/lifecycle/run-effects.test.ts
```

**本课结论：Agent 的扩展能力来自 Tool、Connector、Skill 和执行安全机制的协作，而不是简单地把所有外部 API 都暴露给模型。**
