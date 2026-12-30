---
title: "第 9 课：多租户、权限、RLS 与数据安全"
layout: default
permalink: /rakazo/09-multi-tenant-security.html
---

# **第九课：多租户、权限与数据安全**

[上一篇：第 8 课](/rakazo/08-tools-mcp-skills.html) | [课程目录](/rakazo/) | [下一篇：第 10 课](/rakazo/10-modular-monorepo.html)

> 源码版本：[`74b5350a`](https://github.com/elie222/rakazo/tree/74b5350a1f6db16e5d8b495fa7d510e21c377929)。建议学习：90–120 分钟。流程图和代码摘录省略部分异常/权限分支；实验用于独立测试环境。

这是你如果准备将 Rakazo 修改成自己的 SaaS 产品，必须掌握的一课。

假设平台有 10 万个用户，所有用户共享 API、Worker 和 PostgreSQL。

如何保证：

- 用户 A 无法看到用户 B 的聊天内容？
- 用户 A 的 Agent 无法访问用户 B 的模型凭证？
- 后台 Routine 如何以正确的用户身份执行？
- 同一个组织内如何控制 Bot 的共享权限？

## **9.1 多租户数据模型**

Rakazo 使用 Organization 和 Space 两层结构。

<div class="rakazo-panel rakazo-topology">
  <div class="rakazo-card">
    <strong>Organization</strong>
    <p>组织、成员与管理策略</p>
  </div>
  <p class="rakazo-connector">组织下的独立工作空间</p>
  <div class="rakazo-grid">
    <div class="rakazo-card">
      <strong>研发团队 Space</strong>
      <p>编码 Bot · 测试 Bot</p>
      <p>独立聊天、任务、文件和记忆</p>
    </div>
    <div class="rakazo-card">
      <strong>营销团队 Space</strong>
      <p>SEO Bot · 内容 Bot</p>
      <p>独立聊天、任务、文件和记忆</p>
    </div>
  </div>
</div>

主要数据库表：

| 数据表             | 用途              |
| --------------- | --------------- |
| `organization`  | 组织              |
| `spaces`        | 工作空间            |
| `space_members` | 用户与 Space 的成员关系 |
| `bots`          | Bot 配置          |
| `bot_members`   | Bot 的成员授权       |
| `threads`       | 聊天线程            |
| `runs`          | 执行任务            |
| `secrets`       | 加密凭证            |

Space 是业务数据隔离的重要边界。但部分账号资源，例如用户自身的模型配置、个人凭证和可跨 Space 使用的 Skills，有单独的访问规则。

官方设计文档：[docs/spaces.md](https://github.com/elie222/rakazo/blob/74b5350a/docs/spaces.md?utm_source=chatgpt.com)。

## **9.2 用户身份如何传入数据库？**

源码：

- [apps/api/src/auth/request-session.ts](https://github.com/elie222/rakazo/blob/74b5350a/apps/api/src/auth/request-session.ts?utm_source=chatgpt.com)
- [packages/db/src/database/scope.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/db/src/database/scope.ts?utm_source=chatgpt.com)
- [apps/api/src/routes/context.ts](https://github.com/elie222/rakazo/blob/74b5350a/apps/api/src/routes/context.ts?utm_source=chatgpt.com)

Web 客户端使用 Session Cookie，原生客户端可以使用 Bearer Token。

Web 客户端还会传入：

```
x-rakazo-space-id: space_001
```

但这个值并不是拿来直接信任的。

服务端需要查询当前用户是否拥有该 Space 的成员资格。

核心调用链：

```
requestSession()
  ├── readSession()
  ├── auth.api.getSession()
  ├── requireMembershipStatus()
  └── 产生 Actor
       ├── userId
       └── spaceId
```

随后，`createRouterContext()` 中的认证中间件进入租户上下文，才执行真正的业务 Handler。

## **9.3 PostgreSQL RLS：第二道数据隔离防线**

很多 SaaS 应用采用下面这种方法：

```
SELECT *
FROM runs
WHERE "spaceId" = :current_space_id;
```

但是开发人员如果忘记添加查询条件，就可能出现跨租户数据泄露。

Rakazo 进一步使用 PostgreSQL Row-Level Security（RLS）。

核心文件：

[packages/db/src/database/row-security.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/db/src/database/row-security.ts?utm_source=chatgpt.com)

核心类型：

```
type DbContext =
  | {
      kind: "tenant";
      spaceId: string;
      userId: string;
    }
  | {
      kind: "system";
      reason: string;
    };
```

核心函数：

```
runAsTenant()
runAsSystem()
currentDbContext()
withRowLevelSecurity()
```

Rakazo 使用 Node.js 的 `AsyncLocalStorage` 保存当前异步调用链中的租户身份，数据库包装层再将身份传入 PostgreSQL 连接上下文。

相关数据库设置包括：

```
app.space_id
app.user_id
app.rls_bypass
app.rls_bypass_key
```

最终由 PostgreSQL RLS Policy 决定哪些行允许被读取或者修改。

### RLS 工作原理模拟

<div id="tenant-isolation" class="rakazo-panel">
  <fieldset class="rakazo-tenant-scope">
    <legend>租户数据隔离模拟器 · 当前 Space</legend>
    <div class="rakazo-controls">
      <label><input type="radio" name="tenant-space" value="A" checked> Space A</label>
      <label><input type="radio" name="tenant-space" value="B"> Space B</label>
    </div>
  </fieldset>
  <p>应用执行查询 <code>SELECT * FROM runs</code></p>
  <p>数据库内部的有效数据访问范围</p>
  <div class="rakazo-grid">
    <div class="rakazo-card" data-space="A">
      <strong>Run 001 · Space A</strong>
      <p data-run-label>生成日报</p>
      <p data-run-private hidden>当前租户不可读取</p>
      <strong data-run-status>可见</strong>
    </div>
    <div class="rakazo-card" data-space="B">
      <strong>Run 002 · Space B</strong>
      <p data-run-label hidden>Space B 的任务</p>
      <p data-run-private>当前租户不可读取</p>
      <strong data-run-status>过滤</strong>
    </div>
    <div class="rakazo-card" data-space="A">
      <strong>Run 003 · Space A</strong>
      <p data-run-label>检查网站</p>
      <p data-run-private hidden>当前租户不可读取</p>
      <strong data-run-status>可见</strong>
    </div>
    <div class="rakazo-card" data-space="B">
      <strong>Run 004 · Space B</strong>
      <p data-run-label hidden>Space B 的任务</p>
      <p data-run-private>当前租户不可读取</p>
      <strong data-run-status>过滤</strong>
    </div>
  </div>
</div>

这是对 Space 级别 RLS 的简化示意，实际源码还有用户所有权、组织资源和特殊权限等判定。

## **9.4 Worker 如何跨租户执行？**

Worker 必须看到不同用户的待运行任务，因此不能永远限制在某一个 Space。

Rakazo 将执行过程分成两个阶段：

1. 系统上下文寻找待处理任务。
2. 进入任务对应的租户上下文执行具体业务。

```mermaid
sequenceDiagram
    participant W as Worker
    participant D as PostgreSQL
    participant R as Run Engine
    participant T as Tool Provider
    W->>D: runAsSystem 查找待处理 Run
    D-->>W: runId, spaceId, userId
    W->>R: runAsTenant
    R->>D: 查询租户自己的 Bot 和上下文
    R->>T: 使用授权凭证执行工具
    R->>D: 写入 Run 结果
```

源码：

[packages/adapters/src/runs/wakeups/background-job-handlers.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runs/wakeups/background-job-handlers.ts?utm_source=chatgpt.com)

这就是为什么第六课中，Routine 必须保存 `userId` 和 `spaceId`。

同时，Rakazo 对数据库运行账号和迁移账号进行了区分。

相关源码：[database-access.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/db/src/database/database-access.ts?utm_source=chatgpt.com)。

运行账号不应该拥有 PostgreSQL `SUPERUSER` 或 `BYPASSRLS` 权限。否则精心设计的租户 RLS 策略可能失去作用。

## **9.5 Bot 权限与 Space 权限不同**

源码：

[packages/db/src/bots/bot-access.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/db/src/bots/bot-access.ts?utm_source=chatgpt.com)

关键函数：

```
canViewBot()
visibleBotWhere()
canViewBotRecord()
canEditBotRecord()
canManageBotAccessRecord()
```

即使两个用户属于同一个 Space，也不代表他们对所有 Bot 都有相同的编辑和共享管理权限。

可以将 Rakazo 的权限体系理解为：

```
身份认证
  ↓
组织成员关系
  ↓
Space 成员关系
  ↓
Bot 访问权限
  ↓
MCP、凭证和工具权限
  ↓
Computer 执行租约
```

每一层解决不同的问题，不能用一个简单的 `isAdmin` 字段全部代替。

## **9.6 数据加密与密钥管理**

源码与文档：

- [docs/content-encryption.md](https://github.com/elie222/rakazo/blob/74b5350a/docs/content-encryption.md?utm_source=chatgpt.com)
- [packages/db/src/encryption/content-encryption.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/db/src/encryption/content-encryption.ts?utm_source=chatgpt.com)
- [packages/adapters/src/secrets/secret-store-factory.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/secrets/secret-store-factory.ts?utm_source=chatgpt.com)

Rakazo 的内容静态加密采用 Envelope Encryption（信封加密）。

```mermaid
flowchart TD
    K["Master Key<br/>环境变量或外部密钥提供者"]
    K -->|加密包裹| A["Space A Data Key"]
    K -->|加密包裹| B["Space B Data Key"]
    A -->|AES-256-GCM| CA["Space A 的聊天、事件和文件内容"]
    B -->|AES-256-GCM| CB["Space B 的聊天、事件和文件内容"]
```

当内容加密功能启用后，一些重要字段例如 `messages.blocks`、`events.payload` 等会以密文保存。

因此，直接复制数据库并不意味着可以立即读取所有聊天原文。

但这不是端到端加密：运行中的服务必须具备相应解密能力，才能将用户内容提供给 Agent 和模型处理。

## **9.7 动手实验**

建立两个测试用户，分别属于不同的 Space。

验证：

- 修改 Space 请求头访问另一个租户。
- 使用用户 A 的认证身份请求用户 B 的 Bot。
- 撤销 MCP 授权后再次执行工具。
- 在运行账户下检查 RLS 是否生效。

运行对应的测试：

```
pnpm exec vitest run \
  packages/db/src/database/scope.test.ts \
  packages/db/src/database/row-security.test.ts \
  packages/db/src/bots/bot-access.test.ts
```

真实 PostgreSQL RLS 还应运行：

```
pnpm exec vitest run \
  packages/db/src/database/row-security.postgres.test.ts
```

需要准备仓库要求的 PostgreSQL 测试环境。

**本课结论：多租户安全需要组合身份、资源权限、带 `spaceId` 的数据库策略、凭证管理和计算环境隔离。**
