---
title: "第 10 课：Monorepo、oRPC 与业务模块设计"
layout: default
permalink: /rakazo/10-modular-monorepo.html
---

# 第 10 课：Monorepo、oRPC 与业务模块设计

[上一篇：第 9 课](/rakazo/09-multi-tenant-security.html) | [课程目录](/rakazo/) | [下一篇：第 11 课](/rakazo/11-production.html)

> 源码版本：[`74b5350a`](https://github.com/elie222/rakazo/tree/74b5350a1f6db16e5d8b495fa7d510e21c377929)。建议学习：90 分钟。流程图和代码摘录省略部分异常/权限分支；实验用于独立测试环境。

**学习目标**：理解大型工程为何按业务拆分又共享基础设施，如何处理跨业务调用、接口边界与循环依赖。

## 1. 不是纯技术层，也不是每个业务一个微服务

Rakazo 采用 pnpm workspace、Turborepo，分开应用入口（apps）与共享 Package（packages）。每个 Package 内又按领域组织模块。可以理解为偏模块化单体的共享代码架构，配合 API/Worker 等进程角色，而非强制每个模块远程调用。

```mermaid
flowchart TD
    Clients[Web / Mobile / Desktop] --> RPC[oRPC Contract]
    API[API] --> Core[Shared core]
    Worker[Worker] --> Core
    Core --> Contracts[Contracts]
    RPC --> Contracts
    API --> DB[DB repositories / RLS]
    API --> Adapters[Run Engine / Providers]
    Worker --> DB
    Worker --> Adapters
    Adapters --> Kit[adapter-kit]
    Adapters --> DB
```

方向示意，不代表每对 Package 都可直接依赖；以实际架构检查规则为准。

## 2. oRPC 是什么

Hono 实现 HTTP 与中间件，oRPC 暴露类型安全的远程过程，Zod 描述输入和输出。共享契约负责客户端与服务端的接口约束。不是为 Web、Mobile 各写一套不同的 DTO。

真实调用路线：列出 Bots。

1. [`packages/contracts/src/bots/bots-rpc.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/contracts/src/bots/bots-rpc.ts) 定义 list: oc.output(z.array(ListedBotSchema))。
2. [`apps/web/src/lib/query/rpc.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/apps/web/src/lib/query/rpc.ts) 使用 RPCLink 和 createORPCClient，携带认证及当前 Space 请求头。
3. [`apps/api/src/http/rpc-route.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/apps/api/src/http/rpc-route.ts) 接收请求，Session 与 Actor。
4. [`apps/api/src/routes/context.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/apps/api/src/routes/context.ts) 建立 authed 中间件、租户上下文。
5. [`apps/api/src/routes/bots.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/apps/api/src/routes/bots.ts) 实现 authed.bots.list。
6. [`packages/db/src/bots/bot-repository.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/db/src/bots/bot-repository.ts) 查询数据库，返回符合契约的 DTO。

```mermaid
sequenceDiagram
    participant C as Client
    participant H as Hono oRPC
    participant M as Auth middleware
    participant B as Bot handler
    participant D as Repository
    C->>H: bots.list
    H->>M: verify Session & Space
    M->>B: authed handler
    B->>D: query visible bots
    D-->>B: results
    B-->>C: typed output
```

## 3. 跨业务调用的四种方式

**直接共享公共领域函数**：Routine 用 core/routines/schedule.ts 计算时间。纯算法不需要创建 RPC 服务，更不需要消息队列。

**依赖注入与组合根**：[`apps/api/src/router.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/apps/api/src/router.ts) 的 RouterDeps 和 createRouter(deps) 组装服务，createRouterContext 准备通用能力。HTTP 路由调用业务服务，业务服务可以共享 Repository 和 JobPublisher，而不自己创建 DB Pool 或 Provider。

**抽象接口 / 依赖倒置**：[`packages/adapter-kit/src/background-jobs.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapter-kit/src/background-jobs.ts) 定义 JobPublisher，而 adapters 实现它。类似地 Sandbox Provider 隔离 Boat、Docker、Kubernetes 等实现。业务模块依赖能力，避免依赖具体厂商 API。

**异步工作与恢复**：Run 结束后记忆、文件备份、消息发送、历史压缩等可独立工作使用 keyed backup job。不是所有相互调用都要变成事件；能直接安全开始的工作应立即开始。

示例链：routines route → routines service → core schedule → prisma.routine.create → JobPublisher → wakeRoutine → Run engine。它跨了几个领域模块，却没有互相把 HTTP Router 当成公共服务接口。

## 4. 如何防止依赖腐化

源码：[`scripts/checks/import-boundaries.test.mjs`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/scripts/checks/import-boundaries.test.mjs)、[`scripts/checks/import-boundaries.allowlist.json`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/scripts/checks/import-boundaries.allowlist.json)、[`AGENTS.md`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/AGENTS.md)。

实际仓库通过扫描导入路径冻结 Package 分层。contracts 等叶子包约束、core 对其他 Workspace 包的依赖约束、浏览器禁止引入服务端包等都自动检查；allowlist 冻结历史例外，避免继续增加。还存在 file-kind、文件规模、状态写入等检查。规则不只是一份 README。

```bash
node --test scripts/checks/import-boundaries.test.mjs
pnpm checks
```

## 5. 如果后端使用 Python + FastAPI

这是迁移建议，不是 Rakazo 原有源码。可以保留熟悉的 Router / Service / Repository 分层，但放置在各领域模块中：

```text
agent-platform/
  apps/
    api/app/
      modules/
        bots/{router,service,repository,schemas}.py
        runs/{router,service,repository,schemas}.py
        routines/{router,service,repository,schemas}.py
        threads/
        memory/
        integrations/
      infrastructure/
        database/
        jobs/
        sandbox/
        storage/
      main.py
    worker/
    web/
    mobile/
  packages/
    agent_runtime/
    agent_contracts/
    ts_api_client/
  infra/
```

Python 使用 uv workspace、前端用 pnpm workspace 可作为选择；FastAPI 的 OpenAPI + 生成 TypeScript Client 能提供类似的契约开发体验。PostgreSQL RLS、租约、幂等、任务合并、恢复不应因为换成 Python 而缺失。

实验：为一个小项目实现 Bot 与 Routine 模块；Routine 调用 Run 服务公共接口，不依赖 Run Router。用自动测试约束导入方向，再通过接口注入不同 Sandbox Provider。

---

[上一篇：第 9 课](/rakazo/09-multi-tenant-security.html) | [课程目录](/rakazo/) | [下一篇：第 11 课](/rakazo/11-production.html)
