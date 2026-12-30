---
title: "第 1 课：整体架构与源码地图"
layout: default
permalink: /rakazo/01-architecture.html
---

# 第 1 课：整体架构与源码地图

[课程目录](/rakazo/) | [下一篇：第 2 课](/rakazo/02-message-to-run.html)

> 源码版本：[`74b5350a`](https://github.com/elie222/rakazo/tree/74b5350a1f6db16e5d8b495fa7d510e21c377929)。建议学习：90–120 分钟。本课侧重架构原理，流程图为概念级示意，省略部分异常、权限与持久化分支；后续课程再结合固定版本逐个追踪关键函数。

## 学习目标

我们采用**源码阅读 + 请求链路追踪 + 流程原理分析 + 动手实验**的方式学习 Rakazo，而不是仅仅学习如何部署和使用它。

学完本课，你应该能够：

- 理解整个 Agent 系统的架构及设计思想，区分控制面与计算面。
- 理解用户发送一条消息之后，系统内部大致发生了什么。
- 理解 Agent、LLM、Sandbox、Memory 之间如何协作。
- 理解为什么 Rakazo 不需要为每个用户启动一个常驻 Agent 进程。
- 建立对 Run、Lease、Worker、Space 等核心概念的认识，并知道下一步到哪里阅读源码。

整个系列重点研究八条流程：

| 核心流程 | 需要搞清楚的问题 |
|---|---|
| Run Flow | 一条消息如何变成一次 Agent 执行 |
| Agent Loop | 大模型如何反复推理和调用工具 |
| Sandbox Flow | 沙箱如何创建、停止和恢复 |
| Context Flow | 上下文如何构建、压缩 |
| Memory Flow | 记忆如何生成、存储和读取 |
| Schedule Flow | 定时任务如何唤醒 Agent |
| Recovery Flow | 服务重启后任务如何恢复 |
| Event Flow | 执行状态如何同步到客户端 |

每个流程都从设计原理、调用时序、具体源码和异常处理四个层面展开。

## 1. 先理解系统中的六个对象

| 对象 | 作用 | 生命周期 |
|---|---|---|
| Organization / Space | 组织和工作空间，资源隔离 | 长期 |
| Bot | Agent 的配置、模型、指令、工具与 Computer | 长期 |
| Thread / Message | 会话和消息 | 长期 |
| Run / Attempt | 一次业务执行 / 一次执行尝试 | 临时执行，持久记录 |
| Routine / Job | 长期任务规则 / 一次唤醒或后台工作 | 规则长期，Job 短期 |
| Computer | 命令、浏览器、文件等计算环境 | 按需创建、恢复、休眠 |

一个 Bot 不是常驻的 LLM 进程；一次用户对话也不是一个必须永久存活的 HTTP 请求。

API 和 Worker 共同承载 Run Engine、模型调用与工具调度。Computer 是独立的计算资源，只在任务需要它时才使用。

理解这些对象之间的区别很重要。例如，一次 Run 可以包含多轮模型调用和工具执行；一次执行失败之后可能产生新的 Attempt，但这并不意味着一定要新建一个 Thread 或 Bot。

## 2. 整体系统架构

Rakazo 采用 TypeScript Monorepo 架构，使用 pnpm 和 Turborepo 管理项目，Pi 作为 Agent 核心，PostgreSQL 作为数据库，Graphile Worker 负责后台任务。

下面的架构图将整个系统分成客户端、API / Worker、Agent Runtime、外部服务与持久化层。

```mermaid
flowchart TD
    Client["客户端：Web / Mobile / Desktop / CLI"]
    Client --> Web["Web Server / Proxy"]
    Web --> API["API：Hono + oRPC"]
    Worker["Graphile Worker：后台任务"]
    subgraph Control["控制面：API / Worker 共享逻辑"]
        direction TB
        Engine["Run Engine：执行与恢复"]
        Pi["Pi Agent Runtime"]
        Engine --> Pi
        Pi --> ModelAdapter["Model Adapter"]
        Pi --> Tools["MCP / Built-in Tools"]
        Tools --> SandboxAdapter["Sandbox Adapter"]
    end
    API --> Engine
    Worker --> Engine
    API --> DB[("PostgreSQL")]
    Worker --> DB
    Engine --> DB
    DB -. "NOTIFY" .-> API
    DB -. "NOTIFY" .-> Worker
    ModelAdapter --> Model["外部 LLM Provider"]
    SandboxAdapter --> Computer["Computer / Sandbox"]
    Engine --> Storage["文件与记忆存储"]
    Computer -. "持久化文件" .-> Storage
```

*概念级架构图：连线用于解释调用和数据依赖，不表示部署时的每一条实际网络连接。*

### 2.1 客户端与 API 层

客户端通过 API 与服务端通信。

API 层主要负责 HTTP / RPC 接入、身份验证、Space 上下文、权限检查和业务请求处理。共享的 oRPC 契约为不同客户端提供统一的接口定义。

### 2.2 Run Engine 与 Pi Agent Runtime

Run Engine 负责管理业务执行，包括启动、运行状态处理以及恢复等工作。

Pi Agent Runtime 负责 Agent Loop，包括准备上下文、调用模型、接收工具调用请求、执行工具、将工具结果返回模型，以及决定何时结束循环。

这里需要区别两个概念：

- **Run Engine**：如何管理一次业务执行及其生命周期。
- **Agent Loop**：一次执行内部如何反复调用模型和工具。

### 2.3 Worker 与 PostgreSQL

Graphile Worker 利用 PostgreSQL 处理后台任务，例如调度、恢复与维护工作。数据库记录业务数据、Job、Run 状态、租约及相关事件。

即便客户端离线，已经持久化且符合继续执行条件的 Run 仍然可以继续处理。

核心自托管架构不强制额外运行 Redis、Kafka 或独立向量数据库；外部 Provider 则按实际配置启用。

### 2.4 模型、沙箱与存储

模型调用经由适配层与 LLM Provider 交互。Computer 提供命令执行、浏览器和文件操作等隔离计算能力。文件、Bot Home 和记忆由对应的存储机制管理。

这意味着 Agent 的运行生命周期与 Computer 的生命周期不是同一件事。

## 3. Monorepo 源码地图与阅读顺序

不需要从头到尾阅读所有代码，优先看与 Agent 的执行流程紧密相关的目录。

| 源码目录 | 主要职责 | 阅读优先级 |
|---|---|---|
| `packages/adapters` | Agent Runtime、Run Engine、工具及 Provider 实现 | P0 |
| `apps/api` | API 入口、RPC、鉴权、聊天 Run | P0 |
| `apps/worker` | 后台任务、执行恢复、维护 Job | P0 |
| `packages/db` | Prisma Schema、数据库、事务、RLS、租约 | P0 |
| `packages/adapter-kit` | Provider 抽象接口、Job 协议 | P0 |
| `packages/memory` | 记忆存储 | P1 |
| `packages/contracts` | Zod Schema、oRPC 契约 | P1 |
| `packages/core` | 客户端和服务端共享的业务逻辑和算法 | P1 |
| `infra/compose` / `infra/sandboxes` | 部署及本地计算环境 | P1 |
| `packages/testkit` | 测试、模拟器与评估 | P1 |
| `apps/web` | Web 前端 | P2 |
| `apps/mobile` | 移动端 | P2 |
| `apps/desktop` | 桌面端 | P2 |

P0 是第一阶段的核心阅读范围，P1 在研究特定模块时阅读，P2 在理解服务端流程后再研究。

建议按以下路线进入源码：

```mermaid
flowchart TD
    A["contracts：找到 RPC 契约"] --> B["apps/api：找到请求入口"]
    B --> C["adapters：追踪 Run Engine"]
    C --> D["Agent Runtime：追踪模型与工具"]
    D --> E["adapter-kit：理解 Provider 接口"]
    C --> F["db：理解状态和租约"]
    F --> G["apps/worker：追踪后台恢复"]
```

阅读入口：

- [docs/architecture.md](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/docs/architecture.md)
- [docs/run-execution.md](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/docs/run-execution.md)
- [docs/computer-runtime.md](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/docs/computer-runtime.md)
- [apps/api/src/index.ts](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/apps/api/src/index.ts)
- [apps/worker/src/index.ts](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/apps/worker/src/index.ts)
- [packages/db/prisma/schema.prisma](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/db/prisma/schema.prisma)

## 4. Rakazo 最核心的五个设计思想

### 4.1 Agent Runtime 与 Sandbox Runtime 分离

这是 Rakazo 与很多传统 Agent 部署方式的重要区别。

```mermaid
flowchart TD
    subgraph Agent["Agent Runtime：API / Worker 进程"]
        direction TB
        A["Agent Loop"]
        B["LLM 调用与上下文管理"]
        C["工具调度"]
        A --> B
        A --> C
    end
    C --> P["Sandbox Provider 接口"]
    P --> D
    subgraph Sandbox["Sandbox Runtime：独立计算环境"]
        direction TB
        D["Computer"]
        D --> E["Shell / Python"]
        D --> F["浏览器 / 文件操作"]
    end
```

Pi Agent 并不是运行在 E2B 或 Boat 沙箱里面，而是运行在 Rakazo 的 API 或 Worker 进程中。沙箱主要负责需要隔离计算环境的工具操作。

| Agent Runtime | Sandbox Runtime |
|---|---|
| LLM 调用 | Shell 命令 |
| Agent Loop | Python 等程序执行 |
| 上下文管理 | 浏览器操作 |
| 工具选择与调度 | 文件操作 |

这种设计的好处是：

- 普通对话不一定需要启动沙箱。
- 沙箱停止后，Agent 服务仍然可以工作。
- 沙箱供应商可以独立替换。
- Agent 与计算资源可以分别扩容。

例如，用户只是问“什么是 Monorepo”，模型可能直接生成答案，不需要执行代码；如果用户要求读取文件、运行 Python 并生成报表，Agent 才需要调用相应的工具和计算能力。

是否需要创建、复用或恢复 Computer，取决于具体工具、环境配置及其运行状态，而不是每条用户消息都新建一个沙箱。

这也是我们以后研究如何接入 Boat、阿里云无影或者自建沙箱集群时最重要的前提。

### 4.2 即时执行与持久化恢复相结合

Rakazo 并不是简单地把所有任务扔进消息队列，然后等待 Worker 消费。

其设计原则是：**可以立即执行的任务尽快执行，同时利用数据库中持久化的执行记录保证任务具备恢复条件。**

```mermaid
flowchart TD
    A["接收用户请求"] --> B[("持久化 Run")]
    B --> C["执行方尝试取得执行权"]
    C --> D["Run Engine 执行"]
    D --> E[("记录执行状态与进度")]
    E --> F{"是否正常完成？"}
    F -->|是| G["结束 Run"]
    F -->|进程退出或租约失效| H["Worker 检查待恢复任务"]
    H --> C
```

理解三个关键概念：

- **Run**：持久化的业务执行意图。它不依赖某个 HTTP 请求是否仍然连接。
- **Lease**：具有时效性的执行权，用于协调多个执行方，避免不必要的重复执行。
- **Graphile Worker**：负责后台调度、恢复等工作，而不是 Agent Loop 本身。

如果原来负责执行的进程退出，其他进程可以根据持久化记录及租约状态尝试接管工作。

需要注意的是，恢复不代表任何外部工具副作用都能自动回滚或精确地从原指令继续。具体重试边界、租约规则和幂等性保障需要在 Run Engine 课程中结合源码验证。

### 4.3 Space 是多租户隔离边界

Rakazo 使用 Space 作为业务数据隔离边界，并利用 PostgreSQL Row-Level Security（RLS）实现数据库层面的访问控制。

```mermaid
flowchart TD
    A["用户请求"] --> B["身份验证"]
    B --> C["解析 Space 上下文"]
    C --> D["业务权限检查"]
    D --> E["数据库事务与租户上下文"]
    E --> F[("PostgreSQL RLS")]
    F --> G["允许访问的 Space 数据"]
```

对多租户 SaaS 来说，仅仅依靠每个 CRUD 查询手动拼接租户 ID 容易出现遗漏。RLS 可以作为额外的数据库层防线，限制查询与修改所能访问的记录。

不过，RLS 不是完整的多租户安全机制。文件存储、沙箱权限、外部凭证以及后台 Worker 同样需要正确的租户隔离。后续学习时，我们需要追踪 API 和 Worker 如何建立各自的 Space 上下文。

### 4.4 Provider 抽象

Rakazo 将外部能力抽象成接口，而不是让业务逻辑直接绑定具体供应商。

```mermaid
flowchart TD
    A["Agent Runtime / 工具"] --> B["Sandbox Provider 接口"]
    B --> C["Docker"]
    B --> D["Boat"]
    B --> E["其他 Provider / 自建实现"]
```

*示意：具体可用 Provider 及接口名称以固定版本源码为准。E2B、Daytona 等也可作为理解供应商抽象的对比对象，不代表该版本一定已经内置支持。*

这样设计之后，切换沙箱时，Run Engine 不需要了解不同供应商的底层实现细节，而是通过相应的能力接口操作 Computer。

如果要自行接入新的计算平台，应该优先研究以下问题：

1. Provider 接口如何表达 Computer 的创建、连接、执行及生命周期操作？
2. Adapter 如何将统一操作转换为供应商 API 调用？
3. 如何记录外部 Computer 的身份和状态？
4. 如何处理文件持久化、空闲停止、超时以及恢复？
5. 新供应商能力不足时，如何向上层明确返回错误？

模型、存储等其他外部能力也可以使用类似的抽象思路。

### 4.5 通知与数据读取分离

服务端提交数据变更后，发送轻量通知，客户端或其他进程收到通知后重新读取相关数据。

```mermaid
flowchart TD
    A["API / Worker 更新业务状态"] --> B[("PostgreSQL：持久化状态")]
    B --> C["发送轻量变更通知"]
    C --> D["订阅方收到通知"]
    D --> E["重新读取相关数据"]
    E --> F["更新视图或执行判断"]
```

这种设计避免了将所有业务数据都塞进通知消息，也减少了不同客户端之间的状态同步复杂度。

核心思想是：**通知是唤醒信号，持久化数据才是状态依据。**

如果某条通知丢失，系统不应该仅仅因为丢失通知而永久丢失已经持久化的任务。具体补偿、重连同步与流式输出机制将在后续课程分析。

### 补充：Contract First

Rakazo 还采用了契约优先的接口组织方式：前端与后端共享 RPC 契约，后端负责实现对应业务逻辑。

研究 `packages/contracts` 与 `apps/api` 的关系，有助于理解 Monorepo 中不同应用如何共享类型、参数校验与接口定义，同时保持各自的职责。

## 5. 用户发送一条消息后发生了什么？

这是后面几节课最重要的主线。我们先建立一个简化的执行模型。

```mermaid
flowchart TD
    A["用户发送消息"] --> B["API 接收请求"]
    B --> C["身份验证 / Space 上下文"]
    C --> D["Run Engine：记录并启动执行"]
    D --> E["Pi Agent：准备上下文和工具"]
    E --> F["调用 LLM"]
    F --> G{"需要执行工具？"}
    G -->|是| H["执行 Tool"]
    H --> I["必要时调用 Computer"]
    I --> J["工具结果加入上下文"]
    J --> F
    G -->|否| K["生成最终回答"]
    K --> L["完成 Run：持久化最终状态"]
```

*概念级执行流程。实际运行中还包含流式输出、中间状态持久化、取消、审批及错误处理等分支。*

按步骤理解：

1. **客户端发送消息**：用户在 Web 或 App 中输入问题，客户端调用服务端接口。
2. **API 接入**：服务端验证用户身份，确认 Space 上下文及业务权限。
3. **建立 Run**：将这次执行的意图持久化，并由相应的执行机制启动 Run。
4. **准备 Agent 上下文**：运行时准备模型配置、历史消息、系统指令、可用工具及需要的记忆。
5. **调用 LLM**：模型根据当前上下文输出文本或工具调用请求。
6. **执行工具**：如果模型需要执行工具，运行时解析请求并调度工具。只有需要 Computer 的工具才使用沙箱计算环境。
7. **返回工具结果**：将工具结果加入上下文，再次调用模型。这个过程可以反复多次。
8. **完成 Run**：当 Agent Loop 满足终止条件，Run Engine 处理最终状态及相关数据。

例如，用户要求“读取一个 CSV 文件，计算每个月的销售额，再生成一份分析报告”。从架构上看，一个 Run 可能依次包含读取文件、执行 Python、获取工具结果、总结数据、保存报告等多个步骤，而这些步骤中的模型推理与计算操作分别发生在 Agent Runtime 和 Computer 中。

这里最值得关注的是，**一个 Run 不等于一次模型调用**。Agent Loop 可能调用模型多次，也可能执行多个工具；工具结果会影响下一轮推理。

下一课，我们将沿着这张图进入实际源码，重点定位请求入口、Run 的创建、执行权的取得以及一次 Run 如何进入 Agent Runtime。

## 6. 第一课的源码阅读任务

官方资料：

- [Rakazo GitHub 源码](https://github.com/elie222/rakazo)
- [Architecture Overview 架构说明](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/docs/architecture.md)
- [Run Execution 执行说明](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/docs/run-execution.md)
- [Computer Runtime 沙箱运行原理](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/docs/computer-runtime.md)

先准备一个单独的学习 checkout，不要切换正在运行的生产实例源码。

```bash
git clone https://github.com/elie222/rakazo.git
cd rakazo
git checkout 74b5350a1f6db16e5d8b495fa7d510e21c377929
git rev-parse HEAD
```

固定一个 commit 来学习，可以避免学习过程中上游代码发生变化。

建议按以下步骤阅读：

1. 阅读 README、自托管说明以及根目录的 `package.json`。
2. 查看 `pnpm-workspace.yaml`，了解 Monorepo 如何组织应用和共享包。
3. 分别打开 API 与 Worker 的入口文件，观察它们各自的启动过程。
4. 阅读架构文档与 Computer Runtime 文档，理解控制面与计算面之间的边界。
5. 打开数据库 Schema，查找 Space、Bot、Thread、Run、Computer 等概念对应的数据结构。

不必在第一课读懂每个函数。先画出 API、Worker、PostgreSQL、Model 与 Computer 的连接关系，并尝试定位模块入口即可。

## 7. 动手实验与思考题

### 实验一：比较普通对话与需要计算的任务

如果已经有可用的 Rakazo 测试实例，可以分别发送：

- “用简单的话介绍一下 Monorepo。”
- “使用 Python 生成一份包含 10 行虚拟数据的 CSV 文件。”

观察两次 Run 的工具调用、Computer 状态以及最终输出是否不同。注意模型配置和工具权限会影响实验结果，不要预设每次都会产生完全相同的执行路径。

### 实验二：用自己的话解释架构

假设 Rakazo 有 1000 个用户，其中 100 个用户正在与 AI 对话，只有 10 个用户需要执行 Python 代码。

尝试回答：

1. 是否需要启动 1000 个常驻 Agent 进程？为什么？
2. 是否一定需要启动 100 个沙箱？哪些因素决定实际使用的 Computer 数量？
3. 如果某个沙箱被关闭，用户还能继续和 AI 对话吗？
4. 如果 API 进程突然崩溃，正在执行的任务如何恢复？数据库中的哪些记录能够帮助 Worker 找回 Run？
5. 一个只调用模型生成文字的 Routine，是否需要启动 Computer？
6. 如果将 Boat 换成自己的沙箱服务，优先修改 Run Engine 还是 Provider / Adapter 层？

这些问题基本贯穿 Rakazo 的整个架构设计。暂时回答不完整没有关系，后面的课程将用实际源码逐一验证。

## 8. 本课小结与下一课

本课最重要的认识：

- **Agent Runtime 与 Sandbox Runtime 分离**：Agent 负责推理与调度，Computer 负责隔离计算。
- **Run 与 HTTP 请求分离**：业务执行具有独立的生命周期和持久化状态。
- **Agent Loop 与 Run Engine 分离理解**：前者负责模型工具循环，后者负责管理执行及其生命周期。
- **PostgreSQL 与 Worker 提供执行恢复基础**：状态与执行权记录让后台协调和恢复成为可能。
- **Space 与 Provider 抽象**：分别解决租户隔离和外部能力替换的问题。
- **通知与状态分离**：变更通知用于唤醒，持久化记录是状态依据。

本课是概念级架构导读，尚未逐个核实底层函数的实际调用关系、重试边界或具体 Provider 支持列表。后续课程以固定版本的源码为准。

下一课，从用户发送一条消息开始，追踪 Run Engine 的完整源码执行链路。

---

[课程目录](/rakazo/) | [下一篇：第 2 课](/rakazo/02-message-to-run.html)
