---
title: "第 8 课：MCP、Skills、Code Mode、工具扩展与审批"
layout: default
permalink: /rakazo/08-tools-mcp-skills.html
---

# 第 8 课：MCP、Skills、Code Mode、工具扩展与审批

[上一篇：第 7 课](/rakazo/07-realtime.html) | [课程目录](/rakazo/) | [下一篇：第 9 课](/rakazo/09-multi-tenant-security.html)

> 源码版本：[`74b5350a`](https://github.com/elie222/rakazo/tree/74b5350a1f6db16e5d8b495fa7d510e21c377929)。建议学习：120 分钟。流程图和代码摘录省略部分异常/权限分支；实验用于独立测试环境。

**学习目标**：为通用 Agent 动态扩展工具，并在执行时验证资源权限及处理外部副作用。

## 1. 四种概念

Tool 是具体可调用能力；MCP 是发现、描述、调用外部工具的协议；Skill 是完成某类任务的指令和资源；Code Mode 是使用受控代码组织多次工具调用。不要将 Skill 当成某种新的独占执行进程。

数据模型：

- mcp_servers：name、transport、endpoint、secretId、revision，及用户/组织/Space 相关作用域。
- bot_mcp_servers：botId、serverId、userId、spaceId，用于分配。
- agent_skills：name、content、files、source、所有权及作用域。
- external_effects：runId、kind、idempotencyKey（唯一）、status、request、result，记录副作用。

## 2. MCP 实际源码

| 文件 | 职责 |
|---|---|
| [`packages/adapters/src/mcp/mcp-connector.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/mcp/mcp-connector.ts) | McpConnector.discoverTools，工具调用 |
| [`packages/adapters/src/mcp/mcp-tool-permissions.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/mcp/mcp-tool-permissions.ts) | currentMcpAssignment、mcpToolAllowed |
| [`packages/adapters/src/mcp/remote-mcp.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/mcp/remote-mcp.ts) | listRemoteMcpTools、callRemoteMcpTool、RemoteMcpSessionCache |
| [`packages/adapters/src/mcp/sessions/mcp-sessions.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/mcp/sessions/mcp-sessions.ts) | 连接/session |
| [`packages/adapters/src/mcp/mcp-server-tool.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/mcp/mcp-server-tool.ts) | addMcpServerFromTool |
| [`packages/adapters/src/mcp/mcp-action-approval.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/mcp/mcp-action-approval.ts) | 受约束的审批查询 |
| [`packages/adapters/src/runs/lifecycle/run-effects.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/lifecycle/run-effects.ts) | recordEffect、claimEffect、completeEffect |
| [`apps/api/src/bots/agent-skills.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/apps/api/src/bots/agent-skills.ts) | createAgentSkillsService、resolveSkillContent |
| [`packages/adapters/src/runtime/pi/tools/code-mode/code-mode.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runtime/pi/tools/code-mode/code-mode.ts) | Code Mode |

McpConnector 实现 ConnectorProvider。discoverTools 根据当前 AdapterContext 找到授权的 MCP server，建立或复用 Session，通过 listTools 读取工具定义，用 mcpToolAllowed 过滤，然后生成 ConnectorTool。一条内部路由包含 connectorId、resourceId、resourceRevision 和 toolName。

```mermaid
sequenceDiagram
    participant R as Run Engine
    participant M as McpConnector
    participant D as PostgreSQL
    participant S as MCP Server
    participant L as LLM
    R->>M: discoverTools(context)
    M->>D: query permitted assignments
    M->>S: listTools
    S-->>M: tool schema
    M-->>R: filtered tools and route
    R->>L: context + tools
    L-->>R: tool call
    R->>M: execute
    M->>D: recheck assignment, permissions, revision
    M->>S: callTool
    S-->>M: result
    M-->>R: normalized result
    R->>L: tool result
```

权限不是只在 discovery 阶段验证：如果授权撤销或连接版本改变，执行时还会检查。模型的工具定义不能作为资源授权的凭据。

RemoteMcpSessionCache 按 scope 复用连接，该版本默认空闲 10 分钟，Run 结束后可清理；远程工具请求有不同 Session 使用模式。MCP Session 与用户的长期对话历史不是同一对象。Remote MCP 服务通常经服务端网络访问，不必启动 Computer；stdio 以及其他 connector 也有自己的生命周期。

## 3. 审批及副作用

基于 ExternalEffect 持久化操作意图，认领执行，并保存结果。需要审批的操作等待授权，恢复时重新校验连接、工具、参数与版本。模型不能通过自然语言跳过权限验证。

```mermaid
flowchart TD
    A[Tool Call] --> B[Validate permissions]
    B --> C[Record effect if appropriate]
    C --> D{Approval required?}
    D -->|Yes| E[Wait for approval]
    E -->|Approved| F[Claim execution]
    D -->|No| F
    F --> G[External call]
    G --> H[Persist result]
    G -->|Unknown outcome| I[Reconcile / report uncertainty]
    H --> J[Agent continues]
```

这不是所有工具的固定状态机。读操作与写操作、不同 connector 的风险控制有所区别。Idempotency key 只是本地去重的重要组件，第三方服务是否支持幂等及执行结果是否可查证仍然决定能否安全重试。

## 4. Skill 管理与 Code Mode

AgentSkill 服务读取、验证 SKILL.md 内容，按用户或组织等作用域提供资源。Skill 描述工作方法，例如读取站点、检查内容、生成报告；Tool 实际执行每一步。不同 Skill 可以共享同一个搜索或 Computer 工具。

参考 [`docs/code-mode.md`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/docs/code-mode.md)。Code Mode 默认关闭；配置可信的 Deno 可允许 Agent 用脚本组织工具调用，处理分页、聚合等工作：

```js
// 教学伪代码，实际工具名以 Bot 可用 Connector 为准。
const page = await tools.call({name: "list_tasks", arguments: {}});
return {count: page.items.length};
```

模型获得脚本返回结果，而非必须每处理一页都重新请求模型。满足条件的周期 Routine 可保存并复用脚本，下次调用使用当前数据和授权，不是简单复用旧 tool result。代码执行需要配置、权限及工具预算，不能绕过沙箱或授权。

## 5. 实验

搭建只读测试 MCP Server，提供 get_weather / list_tasks 两个工具；添加 Server 并分配给测试 Bot，执行查询，撤销一个工具权限再执行。观察发现列表与真正执行结果，确认未使用 Computer 时沙箱仍可休眠。

```sql
SELECT id, name, transport, revision FROM mcp_servers;
SELECT "botId", "serverId", "userId", "spaceId" FROM bot_mcp_servers;
SELECT "runId", kind, status FROM external_effects
ORDER BY "createdAt" DESC LIMIT 20;
```

避免在文档或日志中输出 API Key、OAuth token、Secret 内容以及真实工具参数。

```bash
pnpm exec vitest run \
  packages/adapters/src/mcp/mcp-connector.test.ts \
  packages/adapters/src/mcp/remote-mcp.test.ts \
  packages/adapters/src/runs/lifecycle/run-effects.test.ts
```

---

[上一篇：第 7 课](/rakazo/07-realtime.html) | [课程目录](/rakazo/) | [下一篇：第 9 课](/rakazo/09-multi-tenant-security.html)
