---
title: "第 1 课：整体架构与源码地图"
layout: default
permalink: /rakazo/01-architecture.html
---

# 第 1 课：整体架构与源码地图

[课程目录](/rakazo/) | [下一篇：第 2 课](/rakazo/02-message-to-run.html)

> 源码版本：[`74b5350a`](https://github.com/elie222/rakazo/tree/74b5350a1f6db16e5d8b495fa7d510e21c377929)。建议学习：60–90 分钟。流程图和代码摘录省略部分异常/权限分支；实验用于独立测试环境。

**学习目标**：认识 Rakazo 的控制面与计算面，理解为什么它不是「每个用户启动一个 Agent 容器」，并掌握定位源码的方法。

## 1. 先理解系统中的六个对象

| 对象 | 作用 | 生命周期 |
|---|---|---|
| Organization / Space | 组织和工作空间，资源隔离 | 长期 |
| Bot | Agent 的配置、模型、指令、工具与 Computer | 长期 |
| Thread / Message | 会话和消息 | 长期 |
| Run / Attempt | 一次业务执行 / 一次执行尝试 | 临时、持久记录 |
| Routine / Job | 长期任务规则 / 一次唤醒或后台工作 | 规则长期，Job 短期 |
| Computer | 命令、浏览器、文件等计算环境 | 按需创建、恢复、休眠 |

一个 Bot 不是常驻的 LLM 进程；一次用户对话也不是一个必须永久存活的 HTTP 请求。API 和 Worker 共同承载 Run Engine、模型调用与工具调度。Computer 是独立的计算资源，只在任务需要它时才启动。

## 2. 系统架构

```mermaid
flowchart TD
    Client[Web / Mobile / Desktop / CLI] --> Web[Web server / Proxy]
    Web --> API[API：Hono + oRPC]
    API --> DB[(PostgreSQL)]
    Worker[Worker：后台调度与恢复] --> DB
    DB -. NOTIFY .-> API
    DB -. NOTIFY .-> Worker
    API --> Engine[Shared Run Engine]
    Worker --> Engine
    Engine --> Model[Model API]
    Engine --> Tools[MCP / Builtin Tools]
    Engine --> Sandbox[Boat / Docker / Other Sandbox]
    Engine --> Storage[Local or Object Storage]
```

即便用户离线，已经持久化的 Run 仍然可以继续。数据库保存业务、Job、租约和事件；文件和工作环境由存储层管理。核心自托管架构不强制额外运行 Redis、Kafka 或独立向量数据库；可选外部 Provider 则按配置启用。

## 3. Monorepo 源码地图

| 路径 | 责任 |
|---|---|
| `apps/api` | HTTP、RPC、鉴权、聊天 Run |
| `apps/worker` | 定时任务、恢复、维护 Job |
| `apps/web` / `apps/desktop` / `apps/mobile` | 客户端 |
| `packages/contracts` | Zod Schema、oRPC 契约 |
| `packages/core` | 客户端和服务端共享的业务逻辑和算法 |
| `packages/db` | Prisma Schema、事务、RLS、租约 |
| `packages/adapter-kit` | Provider 接口、Job 协议 |
| `packages/adapters` | Agent Engine、Provider、工具和 Computer |
| `packages/memory` | 记忆存储 |
| `packages/testkit` | 测试、模拟器、评估 |
| `infra/compose` / `infra/sandboxes` | 部署及本地计算环境 |

阅读入口：[`docs/architecture.md`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/docs/architecture.md)、[`docs/run-execution.md`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/docs/run-execution.md)、[`apps/api/src/index.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/apps/api/src/index.ts)、[`apps/worker/src/index.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/apps/worker/src/index.ts)、[`packages/db/prisma/schema.prisma`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/db/prisma/schema.prisma)。

## 4. 架构思想

1. **Contract first**：前端调用共享契约，后端实现业务。
2. **持久化意图**：数据库中的 Run 是执行依据，唤醒信号可以丢失并恢复。
3. **计算面解耦**：模型和任务管理在服务端，Computer 不承载整个 Agent Engine。
4. **通知与数据分离**：跨进程通知只提醒读取状态。
5. **Provider 中立**：不同计算、存储、模型和连接方式通过接口接入。
6. **Space 隔离**：请求进入租户上下文，业务授权和 RLS 共同决定访问范围。

## 5. 动手实验

先准备一个单独的学习 checkout，不要切换生产实例的源码。

```bash
git clone https://github.com/elie222/rakazo.git
cd rakazo
git checkout 74b5350a1f6db16e5d8b495fa7d510e21c377929
git rev-parse HEAD
```

阅读 README、自托管说明以及项目的 package.json，按项目声明的 Node、pnpm 和数据库版本准备依赖。先画出 API、Worker、PostgreSQL、Model 与 Computer 的连接关系，再查找每一个模块的入口。

思考：一个只调用模型生成文字的 Routine，需要启动 Computer 吗？API 进程退出后，什么记录可以帮助 Worker 找回 Run？后面第 2、4、6 课会回答这两个问题。

---

[课程目录](/rakazo/) | [下一篇：第 2 课](/rakazo/02-message-to-run.html)
