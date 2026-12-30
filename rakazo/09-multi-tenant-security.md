---
title: "第 9 课：多租户、权限、RLS 与数据安全"
layout: default
permalink: /rakazo/09-multi-tenant-security.html
---

# 第 9 课：多租户、权限、RLS 与数据安全

[上一篇：第 8 课](/rakazo/08-tools-mcp-skills.html) | [课程目录](/rakazo/) | [下一篇：第 10 课](/rakazo/10-modular-monorepo.html)

> 源码版本：[`74b5350a`](https://github.com/elie222/rakazo/tree/74b5350a1f6db16e5d8b495fa7d510e21c377929)。建议学习：90–120 分钟。流程图和代码摘录省略部分异常/权限分支；实验用于独立测试环境。

**学习目标**：在 API 和 Worker 共享数据库的情况下，确保请求、Run、Tool、Computer 和数据在正确的身份及作用域内工作。

## 1. Organization / Space / Bot

Organization 表示组织及管理策略。Space 是工作空间，拥有 Bot、Thread、Run、Routine、Computer 等资源。用户通过 space_members 取得 Space 成员资格，bot_members 进一步分配 Bot 权限。部分个人或组织资源（模型配置、Vault、MCP、Skill）有自己的跨 Space 访问规则，不能一律认为 spaceId 是所有资源的唯一边界。

```mermaid
flowchart TD
    O[Organization] --> S1[Space A]
    O --> S2[Space B]
    S1 --> B1[Bot A]
    S2 --> B2[Bot B]
    B1 --> T1[Thread / Run / Computer]
    B2 --> T2[Thread / Run / Computer]
    U[User] --> M[Member & Resource permissions]
    M --> S1
```

## 2. 鉴权与租户上下文

| 源码 | 关键函数 |
|---|---|
| [`apps/api/src/auth/request-session.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/apps/api/src/auth/request-session.ts) | requestSessions、requestSession |
| [`packages/db/src/database/scope.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/db/src/database/scope.ts) | requireMembershipStatus、requireMembership |
| [`apps/api/src/routes/context.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/apps/api/src/routes/context.ts) | createRouterContext、signedIn、authed |
| [`packages/db/src/database/row-security.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/db/src/database/row-security.ts) | runAsTenant、runAsSystem、withRowLevelSecurity |
| [`packages/db/src/database/database-access.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/db/src/database/database-access.ts) | provisionRuntimeRole、describeRowSecurity |
| [`packages/db/src/bots/bot-access.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/db/src/bots/bot-access.ts) | canViewBot、visibleBotWhere、canEditBotRecord |
| [`packages/adapters/src/runs/wakeups/background-job-handlers.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/wakeups/background-job-handlers.ts) | Job 进入正确租户的逻辑 |

Web 通过 Cookie，原生端可通过 bearer token。x-rakazo-space-id 请求头只是用户选择，API 从 Session 与数据库成员记录确认 Actor，不能信任调用者随意给出的 Space 或 userId。

## 3. PostgreSQL Row-Level Security

DbContext 有 tenant(spaceId, userId) 与显式 system(reason) 两种。AsyncLocalStorage 保持异步调用链中的上下文；数据库包装层为 SQL 连接设置 app.space_id、app.user_id、app.rls_bypass 等，RLS Policy 执行行级过滤。缺失上下文的受保护操作不能当成普通跨租户查询。

```mermaid
sequenceDiagram
    participant C as Client
    participant A as Session middleware
    participant T as Tenant context
    participant D as PostgreSQL RLS
    C->>A: cookie/token + requested space
    A->>D: verify membership
    D-->>A: authorized Actor
    A->>T: runAsTenant
    T->>D: set context & business query
    D-->>T: permitted rows
    T-->>C: response
```

运行角色 rakazo_app 及单独的 migration login 有不同职责。若生产连接使用 SUPERUSER 或 BYPASSRLS，就可能绕开策略，不能把 RLS 当成已验证安全保证。应明确运行账户、迁移账户、系统操作和应用授权的边界。

Worker 需要系统上下文寻找 Job/Run，再根据记录进入对应租户上下文执行。runAsSystem 必须显式标注原因，并非所有后台逻辑都应长期使用系统绕过权限。

## 4. Bot 与工具权限

canViewBot 验证 Bot 可见性，canEditBotRecord / canManageBotAccessRecord 区分编辑与管理。在允许的 Space 中，也需要检查 Bot 是否归档、访问模式、所有者、成员角色和共享规则。

访问链：Session → Organization/Space membership → Bot/Thread access → Credential/Tool authorization → Computer lease。第 8 课的 MCP 权限重查、防止旧 version 的调用就是执行阶段的防线。

## 5. 内容与凭证加密

参考 [`docs/content-encryption.md`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/docs/content-encryption.md)、[`packages/db/src/encryption/content-encryption.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/db/src/encryption/content-encryption.ts)、[`packages/adapters/src/secrets/secret-store-factory.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/secrets/secret-store-factory.ts)。

启用内容加密时，Rakazo 以 Space 的随机 Data Key 加密聊天和事件等内容，使用 Master Key 包裹 Data Key。AES-256-GCM 使用新 IV 与认证数据，绑定内容位置。部分 Vault 与系统保留数据有独立密钥作用域。

```mermaid
flowchart TD
    M[Master Key] --> A[Wrapped Space A Data Key]
    M --> B[Wrapped Space B Data Key]
    A --> C[Encrypted content in Space A]
    B --> D[Encrypted content in Space B]
```

这是静态加密，不是端到端加密：服务端必须能解密内容供 Agent 和模型使用。密钥与备份需分开保护，外部模型接触的数据也需要按权限和隐私策略控制。

## 6. 实验：越权与隔离验证

在本地测试环境建立两个不同 Space 的账号，测试修改请求头、尝试获取对方 Bot、撤销工具授权、运行 Worker 的 Routine。预期只返回授权范围内的资源。测试 RLS 时务必确认连接使用普通运行角色，不用超级用户证明租户隔离。

```sql
SELECT current_user, rolsuper, rolbypassrls
FROM pg_roles WHERE rolname=current_user;
```

```bash
pnpm exec vitest run \
  packages/db/src/database/scope.test.ts \
  packages/db/src/database/row-security.test.ts \
  packages/db/src/bots/bot-access.test.ts
# PostgreSQL 测试需要配置仓库要求的独立数据库：
pnpm exec vitest run packages/db/src/database/row-security.postgres.test.ts
```

结论：身份、成员关系、资源授权、RLS、工具校验、Computer 租约及加密互补，不能仅依赖一层 SQL where。

---

[上一篇：第 8 课](/rakazo/08-tools-mcp-skills.html) | [课程目录](/rakazo/) | [下一篇：第 10 课](/rakazo/10-modular-monorepo.html)
