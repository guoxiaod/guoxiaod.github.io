---
title: "第 10 课：Monorepo、oRPC 与业务模块设计"
layout: default
permalink: /rakazo/10-modular-monorepo.html
---

# **第十课：Monorepo、oRPC 与大型业务模块设计**

[上一篇：第 9 课](/rakazo/09-multi-tenant-security.html) | [课程目录](/rakazo/) | [下一篇：第 11 课](/rakazo/11-production.html)

> 源码版本：[`74b5350a`](https://github.com/elie222/rakazo/tree/74b5350a1f6db16e5d8b495fa7d510e21c377929)。建议学习：90 分钟。流程图和代码摘录省略部分异常/权限分支；实验用于独立测试环境。

这课与你最近提出的问题直接相关：

> 为什么 Rakazo 这么大的项目按业务划分目录？不同业务之间相互调用时，它是如何解决的？

## **10.1 Rakazo Monorepo 整体结构**

源码：[docs/architecture.md](https://github.com/elie222/rakazo/blob/74b5350a/docs/architecture.md?utm_source=chatgpt.com)

```
rakazo/
├── apps/
│   ├── api/
│   ├── worker/
│   ├── web/
│   ├── desktop/
│   ├── mobile/
│   └── cli/
│
├── packages/
│   ├── contracts/
│   ├── core/
│   ├── db/
│   ├── auth/
│   ├── adapter-kit/
│   ├── adapters/
│   ├── memory/
│   ├── logging/
│   └── testkit/
│
├── infra/
│   ├── compose/
│   └── sandboxes/
├── scripts/
├── pnpm-workspace.yaml
└── turbo.json
```

Rakazo 并不是纯粹按技术层组织，也不是将每一个业务变成微服务。

它更接近：

**Monorepo + Modular Monolith + 按业务组织的模块 + Provider/Adapter 架构。**

<div class="rakazo-panel rakazo-topology">
  <div class="rakazo-card">
    <strong>应用入口层</strong>
    <p>Web / App · API · Worker</p>
  </div>
  <div class="rakazo-card">
    <strong>共享业务包和服务端能力</strong>
    <p><code>core</code> · <code>db</code> · <code>adapters</code> · <code>auth</code> · <code>memory</code> · <code>adapter-kit</code></p>
  </div>
  <div class="rakazo-card">
    <strong>contracts</strong>
    <p>API 输入输出、Zod Schema、共享协议</p>
  </div>
</div>

上图说明职责层次，不代表每个包之间都允许直接依赖。

## **10.2 每个 Package 的职责**

| Package       | 职责                                      |
| ------------- | --------------------------------------- |
| `contracts`   | 请求、响应和共享类型定义                            |
| `core`        | 可在客户端和服务端复用的业务逻辑、Reducer、算法             |
| `db`          | Prisma 模型、数据库访问、事务、RLS、租约               |
| `adapter-kit` | Provider 抽象接口及通用协议                      |
| `adapters`    | Provider 实现、Agent Engine、Tools、Computer |
| `auth`        | 用户登录及 Session                           |
| `memory`      | 记忆存储                                    |
| `testkit`     | 测试工具、模拟器、评估框架                           |

比如 Cron 计算放在 `core` 中，而 Routine 的数据库保存、Worker 执行放在服务端相关模块中。

这样 Cron 规则也可以被前端复用。

## **10.3 oRPC 究竟起什么作用？**

你刚刚在其他对话里也问过 oRPC。

Rakazo 使用：

```
Hono + oRPC + Zod
```

三者职责不同：

| 技术   | 职责                 |
| ---- | ------------------ |
| Hono | HTTP Server、路由及中间件 |
| oRPC | 类型安全的远程过程调用        |
| Zod  | 请求输入、返回结果的 Schema  |

它不是在每一个客户端分别维护 API DTO。

### **以列出 Bots 为例**

第一步：定义 Contract。

源码：[packages/contracts/src/bots/bots-rpc.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/contracts/src/bots/bots-rpc.ts?utm_source=chatgpt.com#L81)

实际 Contract：

```
list: oc.output(z.array(ListedBotSchema))
```

第二步：实现 API Handler。

源码：[apps/api/src/routes/bots.ts](https://github.com/elie222/rakazo/blob/74b5350a/apps/api/src/routes/bots.ts?utm_source=chatgpt.com)

```
authed.bots.list
```

第三步：客户端调用。

源码：[apps/web/src/lib/query/rpc.ts](https://github.com/elie222/rakazo/blob/74b5350a/apps/web/src/lib/query/rpc.ts?utm_source=chatgpt.com)

客户端基于共享 Contract 构造类型安全的 RPC Client。

### **完整时序图**

```mermaid
sequenceDiagram
    participant C as Web / App
    participant R as oRPC Client
    participant A as Hono API
    participant M as Auth Middleware
    participant B as Bots Handler
    participant D as Repository
    C->>R: bots.list()
    R->>A: HTTP RPC Request
    A->>M: 校验 Session 和 Space
    M->>B: 进入租户上下文
    B->>D: 查询可访问 Bot
    D-->>B: 数据库结果
    B-->>A: DTO
    A-->>R: Contract 定义的输出类型
    R-->>C: 安全的 Bot 列表
```

oRPC 对于所有客户端都是 TypeScript 的项目很方便。

但对于你喜欢的 FastAPI 后端，没有必要为了模仿 Rakazo 而强行使用 TypeScript 后端。FastAPI 的 OpenAPI Schema 配合 TypeScript 客户端生成工具，可以实现类似的 Contract-First 开发体验。

## **10.4 不同业务模块之间到底如何调用？**

以第六课为例：

```
Routine
  ├── 需要计算 Cron
  ├── 需要写入数据库
  ├── 需要创建 Run
  ├── 需要安排后台 Job
  └── 需要更新客户端状态
```

对应实际源码：

| 调用方                                                   | 被调用能力            |
| ----------------------------------------------------- | ---------------- |
| `apps/api/src/routes/routines.ts`                     | Routine API 入口   |
| `apps/api/src/routines/routines.ts`                   | Routine 创建、转换及验证 |
| `packages/core/src/routines/schedule.ts`              | Cron 计算          |
| `packages/adapters/src/runs/assembly/run-routines.ts` | Run 创建及任务执行      |
| `packages/adapter-kit/src/background-jobs.ts`         | JobPublisher 协议  |
| `packages/adapters/src/runs/wakeups/wakeup.ts`        | JobPublisher 实现  |

Rakazo 解决跨业务调用，主要依靠下面四种机制。

### **方法一：直接导入其他模块的公共函数**

例如 Routine 模块需要 Cron 计算，就从 `core` 中导入相关函数。

这是正常的模块依赖，不一定需要 Event Bus。

### **方法二：通过依赖注入共享服务**

例如：

```
interface RouterDeps {
  prisma: PrismaClient;
  // 其他依赖
}
```

然后由入口统一构造服务和路由：

```
createRouter(deps)
```

实际源码：[apps/api/src/router.ts](https://github.com/elie222/rakazo/blob/74b5350a/apps/api/src/router.ts?utm_source=chatgpt.com#L255)。

它通过 `createRouterContext(deps)` 组装公共上下文，再组合各业务模块的路由。

因此，Routine 模块可以使用 JobPublisher，而不需要自己初始化一套 Graphile Worker。

### **方法三：通过抽象接口实现依赖倒置**

例如：

```mermaid
flowchart TD
    R["Run Engine"] --> P["Sandbox Provider Interface"]
    P --> B["Boat"]
    P --> D["Docker"]
    P --> K["Kubernetes"]
```

Run Engine 不必知道每个 Sandbox Provider 的 HTTP 请求细节。

### **方法四：使用异步任务进行解耦**

例如 Run 完成后，需要：

- 记忆保存。
- 文件保存。
- 外部消息发送。
- 历史压缩。

其中能够独立恢复的异步工作，可以通过 JobPublisher 安排备用任务，而不是将所有逻辑堆在 Run Engine 中。

但是 Rakazo 不会为了所有跨模块调用都使用消息队列。它的仓库约定甚至明确强调：应当尽可能在当前进程开始可立即执行的工作。

## **10.5 如何防止大型项目出现循环依赖？**

Rakazo 不只是靠开发人员自觉。

它有一个实际的自动化架构检查：

[scripts/checks/import-boundaries.test.mjs](https://github.com/elie222/rakazo/blob/74b5350a/scripts/checks/import-boundaries.test.mjs?utm_source=chatgpt.com)

检查规则包括：

- `contracts` 等叶子包不应依赖上层业务实现。
- `core` 的内部 Workspace 依赖受到限制。
- 浏览器代码不能随意引入服务端 Package。
- 已存在的部分历史违规依赖通过 allowlist 管理，阻止新增违规。

历史例外记录：

[scripts/checks/import-boundaries.allowlist.json](https://github.com/elie222/rakazo/blob/74b5350a/scripts/checks/import-boundaries.allowlist.json?utm_source=chatgpt.com)

这比单纯在团队 Wiki 中写目录结构规范有效得多。

## **10.6 如果你使用 FastAPI + TypeScript，我建议如何组织？**

考虑到你之前习惯按技术层划分目录，又担心按业务划分后跨业务调用困难，我建议采用混合结构。

```
my-agent-platform/
├── apps/
│   ├── api/
│   │   └── app/
│   │       ├── modules/
│   │       │   ├── bots/
│   │       │   │   ├── router.py
│   │       │   │   ├── service.py
│   │       │   │   ├── repository.py
│   │       │   │   └── schemas.py
│   │       │   ├── threads/
│   │       │   ├── runs/
│   │       │   ├── routines/
│   │       │   ├── memory/
│   │       │   └── integrations/
│   │       ├── infrastructure/
│   │       │   ├── database/
│   │       │   ├── jobs/
│   │       │   ├── storage/
│   │       │   └── sandbox/
│   │       └── main.py
│   ├── worker/
│   ├── web/
│   └── mobile/
├── packages/
│   ├── agent_runtime/
│   ├── agent_contracts/
│   └── ts-api-client/
└── infra/
```

其中：

- Python 使用 `uv workspace` 管理共享后端包。
- TypeScript 使用 pnpm workspace。
- 可以使用 Turborepo 或其他统一任务编排工具管理整个 Monorepo。
- 单个业务模块内部可以继续使用 Router、Service、Repository 分层。

这样既能享受到按业务组织的优点，又保留你熟悉的按层开发方式。

## **10.7 动手实验**

在固定 commit 下运行：

```
node --test scripts/checks/import-boundaries.test.mjs
```

然后选取一个简单业务，例如 `bots.list`，依次追踪：

1. Contract 定义。
2. API Router。
3. 认证中间件。
4. 业务逻辑。
5. Repository。
6. 客户端调用。

最好自己实现一个小型 FastAPI 项目，采用相同的模块职责，然后增加 Routine 对 Run 模块的调用。

**本课结论：目录结构本身不是关键，真正关键的是依赖方向、公共接口、业务边界以及自动化约束。**
