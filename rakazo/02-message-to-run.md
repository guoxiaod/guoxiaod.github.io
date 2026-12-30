---
title: "第 2 课：用户消息到 Run Engine 的完整流程"
layout: default
permalink: /rakazo/02-message-to-run.html
---

# 第 2 课：用户消息到 Run Engine 的完整流程

[上一篇：第 1 课](/rakazo/01-architecture.html) | [课程目录](/rakazo/) | [下一篇：第 3 课](/rakazo/03-pi-agent.html)

本课基于 Rakazo GitHub 的实际源码版本：

- 仓库：[elie222/rakazo](https://github.com/elie222/rakazo)
- 分支：`main`
- 学习版本：[`74b5350a`](https://github.com/elie222/rakazo/commit/74b5350a1f6db16e5d8b495fa7d510e21c377929)
- 版本日期：2026 年 12 月 30 日
- 官方执行机制文档：[docs/run-execution.md](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/docs/run-execution.md)
- 建议学习时间：90–120 分钟。

**学习目标：** 从用户点击发送按钮开始，逐步追踪消息请求、Run 创建、任务唤醒、执行权争抢、上下文组装、Agent Runtime 执行、流式事件以及数据库状态变化。重点理解 Rakazo 为什么这样设计，以及这种架构如何实现低延迟、分布式执行和故障恢复。

> 本课以普通空闲私聊中发送消息为主线，图示和伪代码会省略部分异常、权限与特殊业务分支。数据库示例中的 ID 为教学示例，动手实验应在独立的开发测试环境中进行。

## 1. 首先理解三个核心概念

Rakazo 不是收到用户消息后，就直接调用大模型返回答案的普通聊天系统。

它把聊天、任务和实际执行拆成了不同的业务实体。

| 实体 | 职责 |
| --- | --- |
| Thread | 一个聊天会话 |
| Message | 会话中的一条消息 |
| Run | 一次 Agent 工作任务 |
| RunAttempt（实际 Schema 中名为 Attempt） | 某次 Run 的具体执行尝试 |
| Event | 会话中发生的事件 |
| SteeringMessage | 执行期间用户追加的引导消息 |

其中最值得理解的是 **Run 与 Attempt 的区别**。

```mermaid
flowchart TD
    T["Thread：聊天会话"] --> M["用户：帮我分析网站访问日志"]
    M --> R["Run 001：分析访问日志"]
    R --> A1["Attempt 1：第一次执行"]
    A1 --> F["执行中断：例如执行进程发生故障"]
    F --> A2["Attempt 2：其他进程接管或重试"]
    A2 --> S["执行完成"]
```

一个 Run 可以存在多次执行尝试，但它仍然代表同一个逻辑工作任务。

**Run 是业务层面的工作单位，Attempt 是运行层面的执行单位。**

这种分离为后续的重试、故障恢复、人工介入、任务继续执行奠定了基础。

另外，一条 Message 并不一定创建一个新的 Run。用户在 Agent 工作期间发送补充消息，可以引导正在执行的 Run；群聊中的消息也可能触发多个 Run。

## 2. 完整执行链路概览

以用户在一个空闲的私聊中发送普通消息为例：

```mermaid
flowchart TD
    A["threads.send：oRPC API 请求入口"] --> B["sendAsUser：检查权限、模型和目标会话"]
    B --> C["sendThreadMessage：消息路由与数据库事务"]
    C --> D["queueChatTurn：持久化 Run，状态为 queued"]
    D --> E["wakeRun：事务提交后唤醒任务"]
    E --> F["RunJobPublisher.enqueue：记录唤醒时间"]
    F --> G["RunStarter.start：在进程中启动独立执行任务"]
    G --> H["continueRun：进入 Run Executor"]
    H --> I["claimRunAttempt：取得执行权及租约"]
    I --> J["assembleRunTurn：组装模型、上下文与工具"]
    J --> K["runModelTurn：进入 Agent Runtime"]
```

这条调用链中，最重要的分界点是：

- `queueChatTurn()` 之前：处理用户请求。
- `wakeRun()` 之后：启动后台执行。
- `claimRunAttempt()`：确定哪个进程拥有此次执行权。
- `runModelTurn()`：开始真正的 AI 工作。

**一个重要发现：当前学习版本的 Rakazo，普通 Run 并不是先进入 Graphile Worker 队列，再等待 Worker 消费。**

默认的直接调度路径在产生任务的进程中启动执行，Graphile 主要负责定时及维护类工作；数据库则承担持久化和故障恢复职责。

这正是本课最值得研究的架构设计之一。

### 2.1 源码阅读地图

建议按下面的顺序打开文件，而不是按项目目录逐个阅读。

| 文件 | 关键函数 / 类 |
| --- | --- |
| [apps/api/src/routes/threads.ts](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/apps/api/src/routes/threads.ts) | `threadsRoutes`、发送消息 Handler |
| [apps/api/src/threads/thread-send.ts](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/apps/api/src/threads/thread-send.ts) | `sendAsUser()` |
| [apps/api/src/threads/thread-dispatch.ts](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/apps/api/src/threads/thread-dispatch.ts) | `sendThreadMessage()` |
| [apps/api/src/threads/send-receipt.ts](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/apps/api/src/threads/send-receipt.ts) | 发送回执与幂等、唤醒 |
| [packages/db/src/threads/queue-chat.ts](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/db/src/threads/queue-chat.ts) | `queueChatTurn()` |
| [packages/db/src/threads/events.ts](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/db/src/threads/events.ts) | 消息、事件及 `finalizeRun()` |
| [packages/adapters/src/runs/wakeups/wake-run.ts](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/wakeups/wake-run.ts) | `wakeRun()` |
| [packages/adapters/src/runs/wakeups/run-wakeup.ts](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/wakeups/run-wakeup.ts) | `RunJobPublisher`、`RunStarter`、`RunWorkerHost` |
| [packages/adapters/src/runs/executor/executor.ts](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/executor/executor.ts) | `continueRun()`、内部 `execute()` |
| [packages/adapters/src/runs/lifecycle/run-attempt.ts](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/lifecycle/run-attempt.ts) | `claimRunAttempt()`、`holdRun()` |
| [packages/adapters/src/runs/assembly/run-assembly.ts](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/assembly/run-assembly.ts) | `assembleRunTurn()` |
| [packages/adapters/src/runs/turn/run-model-turn.ts](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/turn/run-model-turn.ts) | `runModelTurn()` |

---

# 第一部分：用户消息如何被转换为 Run

## 3. 请求入口：`threads.send`

源码：[apps/api/src/routes/threads.ts:414–421](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/apps/api/src/routes/threads.ts#L414-L421)

Rakazo 使用 oRPC 定义接口。用户点击发送按钮后，服务端对应的 handler 是 `authed.threads.send.handler`。

实际调用关系如下：

```text
threads.send.handler
  └── send()
        └── sendAsUser()
              └── sendThreadMessage()
```

这里的 `authed` 代表经过身份认证的接口，`context.actor` 则用于确定当前操作人的身份和所属 Space。

接着进入：

[apps/api/src/threads/thread-send.ts:33–122](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/apps/api/src/threads/thread-send.ts#L33-L122)

`sendAsUser()` 主要完成四项检查，而且源码采用并行读取的方式减少请求延迟：

| 函数 | 作用 |
| --- | --- |
| `sendModelAccess()` | 检查模型是否可用 |
| `resolveThreadTarget()` | 确定目标 Bot 或群聊 |
| `loadMessageAuthor()` | 获取发送人信息 |
| `teachingHoldsChat()` | 确定当前会话是否被教学流程占用 |

检查通过后，调用 `sendThreadMessage()`。

这一层没有真正执行 Agent，也不负责调用大模型。

## 4. 消息分发：`sendThreadMessage()`

源码：[apps/api/src/threads/thread-dispatch.ts:207](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/apps/api/src/threads/thread-dispatch.ts#L207)

这个文件是本课**第一个重点阅读的文件**。

它要解决一个很重要的问题：

> 用户发送了一条消息，应该创建新任务，还是把它发送给正在执行的任务？

```mermaid
flowchart TD
    S["sendThreadMessage()"] --> L["数据库事务内锁定 Thread"]
    L --> M["保存用户 Message"]
    M --> Q{"已有可接收消息的活跃 Run？"}
    Q -->|否| N["创建新 Run：queueChatTurn()"]
    Q -->|是| P["引导或继续旧 Run：Steering / Answer"]
    N --> C["Commit"]
    P --> C
    C --> W["Notify / Wake"]
```

这是普通私聊的简化路由逻辑，省略群聊、停止、接管等特殊分支。

这个函数中，建议优先研究下面几个位置。

### 4.1 幂等处理：防止重复发送

[源码 L249–256](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/apps/api/src/threads/thread-dispatch.ts#L249-L256)

首先调用 `replayExistingSend()`，利用 `clientNonce` 查找之前是否已经成功发送过同一条消息。

相应实现：[send-receipt.ts:26–99](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/apps/api/src/threads/send-receipt.ts#L26-L99)。

例如用户第一次发送消息成功了，但是因为网络问题，客户端没有收到 HTTP 响应，于是重新发送请求。

Rakazo 可以返回原有的发送结果，而不是再创建一个任务。

```mermaid
sequenceDiagram
    participant C as Client
    participant A as API
    participant D as PostgreSQL
    C->>A: Send with clientNonce
    A->>D: Save Message, Run and receipt
    D-->>A: Commit
    Note over C,A: Response lost due to network
    C->>A: Retry with same clientNonce
    A->>D: replayExistingSend
    D-->>A: Existing receipt
    A-->>C: Return original result
```

注意：幂等解决的是同一个请求因网络重试等原因重复提交的问题，不意味着用户两次独立发送相同文本一定会合并。

### 4.2 数据库行锁：防止并发创建 Run

[源码 L399–414](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/apps/api/src/threads/thread-dispatch.ts#L399-L414)

这里使用了 PostgreSQL 的 `SELECT ... FOR UPDATE`，锁住当前 Thread 行，然后读取活跃的 Run。

假设用户连续发送两条消息，而且两个 HTTP 请求同时到达服务器：

- 请求 A 获得 Thread 行锁，发现没有 Run，于是创建 Run。
- 请求 B 等待 A 提交事务。
- 请求 B 获得行锁后，可以读取到 A 创建的 Run，进而决定是否引导该 Run。

```mermaid
sequenceDiagram
    participant A as Request A
    participant D as PostgreSQL
    participant B as Request B
    A->>D: Lock Thread row
    D-->>A: Lock acquired
    B->>D: Lock same Thread row
    Note over B,D: B waits for A
    A->>D: Read active Run
    A->>D: Create Run and commit
    D-->>B: Lock acquired
    B->>D: Read active Run again
    D-->>B: Run created by A
    B->>D: Route new message to existing Run if eligible
```

这不仅是普通的并发锁，也是整个消息路由机制正确运行的基础。

### 4.3 保存用户 Message

[源码 L423–459](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/apps/api/src/threads/thread-dispatch.ts#L423-L459)

调用 `createThreadMessageInTransaction()`，保存用户消息内容、附件、发送人、会话及消息序号等数据。

随后判断消息应该如何处理。

| 当前情况 | 处理方式 |
| --- | --- |
| 会话空闲 | 创建新的 Run |
| 自己的 Run 正在执行 | 创建 SteeringMessage 等待 Agent 消费 |
| Run 等待用户回答 | 尝试回答并恢复原 Run |
| 用户发送停止指令 | 触发取消流程 |
| 消息只发给人类成员 | 可以不创建 Run |

如果是其他成员发来的消息，Rakazo 还要考虑权限归属，不能直接让他们的指令继承当前用户的执行身份。

### 4.4 创建 Run：`queueChatTurn()`

调用位置：[thread-dispatch.ts:588–613](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/apps/api/src/threads/thread-dispatch.ts#L588-L613)。

实际实现：[packages/db/src/threads/queue-chat.ts](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/db/src/threads/queue-chat.ts)。

它负责完成三个操作：

1. 创建 Run，初始状态为 `queued`，触发类型为 `user`。
2. 建立 Message 与 Run 的关联。
3. 创建 `thread.message.created` 事件。

源码对于空闲会话还有一个优化：预先分配 Run ID，然后使用 PostgreSQL CTE 将 Run 插入与 Event 插入合并到一次 SQL 操作中。

此时真正的 Agent 工作还没有开始。

## 5. 第一次数据库状态变化

假设用户发送：

> 帮我写一个 Python 程序，计算 1 到 100 的和。

事务提交后，数据库中的简化记录如下，ID 为教学示例。

### messages

| 字段 | 值 |
| --- | --- |
| id | msg_001 |
| threadId | thread_001 |
| role | user |
| runId | run_001 |
| seq | 1 |

### runs

| 字段 | 值 |
| --- | --- |
| id | run_001 |
| sourceMessageId | msg_001 |
| trigger | user |
| status | queued |
| leaseOwner | null |
| leaseFence | 0 |
| startedAt | null |

### events

| 字段 | 值 |
| --- | --- |
| threadId | thread_001 |
| type | thread.message.created |
| runId | run_001 |

以上三个实体的写入处于同一个数据库事务。

这样就避免了用户消息已经保存，但对应 Run 尚未成功创建等不一致情况。

这里要记住：`queued` 代表一个已经持久化、等待取得执行权的 Run，而不必然代表一个进入了 Graphile Worker 的普通队列任务。

---

# 第二部分：Run 如何被调度执行

## 6. `wakeRun()`：为什么不使用普通任务队列？

在消息提交后，`sendThreadMessage()` 会执行两个相对独立的操作：

- 通知客户端会话发生了变化。
- 唤醒需要执行的 Run。

源码：

- [thread-dispatch.ts:902–930](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/apps/api/src/threads/thread-dispatch.ts#L902-L930)
- [send-receipt.ts:17–24](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/apps/api/src/threads/send-receipt.ts#L17-L24)
- [wake-run.ts:12–26](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/wakeups/wake-run.ts#L12-L26)

实际调用链：

```text
sendThreadMessage()
  └── enqueueRunsNeedingContinue()
        └── wakeRun()
              └── jobs.enqueue()
```

虽然接口名称是 `enqueue()`，但实际的运行机制并不是普通的消息队列。

真正的秘密在这个文件：

[packages/adapters/src/runs/wakeups/run-wakeup.ts](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/wakeups/run-wakeup.ts)

### 6.1 `RunJobPublisher`

[源码 L212–245](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/wakeups/run-wakeup.ts#L212-L245)

它对任务进行了分流。

```mermaid
flowchart TD
    E["RunJobPublisher.enqueue()"] --> Q{"任务是否为 run.continue？"}
    Q -->|是| W["更新 Run 的 wakeAt"]
    W --> S["RunStarter.start()"]
    S --> R["当前进程尝试直接执行"]
    Q -->|否| G["委托底层 JobPublisher"]
    G --> B["Graphile Worker 调度"]
    B --> J["执行其他后台任务"]
```

如果任务名称是 `run.continue`，它直接更新 Run 的 `wakeAt`，然后调用 `RunStarter.start()`。

其他任务才交给底层的后台任务发布器。

### 6.2 `RunStarter`

[源码 L89–209](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/wakeups/run-wakeup.ts#L89-L209)

`RunStarter.start()` 判断任务是否已经到期：

- 立即执行：异步调用 `begin()`。
- 将来执行：创建定时器。
- 当前进程停止或内存不足：通过 realtime 发送接管通知。

任务最终经过 `dispatchBackgroundJob()` 进入 `run.continue` handler。

[background-job-handlers.ts:260–269](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/wakeups/background-job-handlers.ts#L260-L269)

该 handler 最终调用：

```typescript
executor.continueRun(runId, workerId)
```

在 API 服务初始化时，这些对象就已经被创建并绑定起来。

见 [apps/api/src/app.ts:264–282](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/apps/api/src/app.ts#L264-L282) 和 [app.ts:559–563](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/apps/api/src/app.ts#L559-L563)。

### 6.3 为什么这样设计？

对比传统的任务队列架构：

**传统队列模式**

```mermaid
flowchart TD
    A["API"] --> Q["Queue"]
    Q --> W["Worker"]
    W --> R["Run Executor"]
```

用户任务依赖消息投递、队列消费和 Worker 执行容量。

**Rakazo 直接调度模式**

```mermaid
flowchart TD
    subgraph AP["同一个 API 进程"]
        A["API 接收请求"] --> R["Run Executor：独立异步任务"]
    end
    A --> D["PostgreSQL：Run 状态"]
    R -->|Lease / Fence| D
    W["Worker / 其他可用执行进程"] -->|故障扫描与恢复| D
```

正常情况直接执行；发生故障或资源不足时可以由其他执行进程接管。

这样设计的好处：

- 减少交互任务启动延迟。
- 慢任务不会占用一个固定队列消费槽，进而阻塞其他独立任务。
- API 和 Worker 都可以执行 Run。
- 不必为每个用户创建一个独立的 Agent 进程。

这对研究 Hermes 启动慢的问题尤其有参考价值。Rakazo 将 **Agent 的执行任务** 与 **长期存在的服务进程** 分离，不需要把每次聊天都变成一个新进程的启动过程。

不过，它并不是完全没有资源限制。`RunExecutionHost` 会检查物理内存和 JavaScript Heap 是否有足够空间。

对于未来自己实现类似的系统，一个值得思考的问题是：是否应该把普通实时对话和长时间后台任务统一塞进同一个队列，还是像 Rakazo 一样将交互任务的快速启动和持久化保障分开处理？

---

# 第三部分：Run Executor 与执行权

## 7. 进入真正的执行器

源码：[packages/adapters/src/runs/executor/executor.ts:89–145](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/executor/executor.ts#L89-L145)

这是本课**第二个重点阅读的文件**。

它的核心执行逻辑可以简化为如下伪代码（省略日志、异常处理及部分参数，并非逐字源码）：

```typescript
const run = await findContinuableRun(...);

if (!run) return;

const claim = await claimRunAttempt(...);

if (!claim) return;

const hold = holdRun(...);

try {
    const turn = await assembleRunTurn(...);

    if (!turn) return;

    await runModelTurn(...);
} finally {
    await releaseRunHold(...);
}
```

可以看出，Run Executor 并没有自己实现 Agent Loop，而是负责整个工作任务的生命周期。

| 函数 | 职责 |
| --- | --- |
| `findContinuableRun()` | 读取 Run，检查是否可以继续 |
| `claimRunAttempt()` | 争抢执行权，创建 Attempt |
| `holdRun()` | 建立租约续期及执行环境 |
| `assembleRunTurn()` | 组装执行上下文 |
| `runModelTurn()` | 运行 Agent Runtime |
| `releaseRunHold()` | 释放此次执行所持有的资源 |

```mermaid
flowchart TD
    A["continueRun()"] --> B["findContinuableRun()"]
    B --> Q{"Run 可以继续？"}
    Q -->|否| X["退出"]
    Q -->|是| C["claimRunAttempt()"]
    C --> P{"获得执行权？"}
    P -->|否| X
    P -->|是| H["holdRun()"]
    H --> T["assembleRunTurn()"]
    T --> M["runModelTurn()"]
    M --> F["finally: releaseRunHold()"]
```

上图描述成功进入 Agent 执行的主路径；获得执行权后，即使组装上下文失败或退出，也会进入资源释放逻辑。

## 8. Lease 与 Fence：分布式执行的核心原理

源码：

- [run-attempt.ts:152–197](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/lifecycle/run-attempt.ts#L152-L197)
- [run-lifecycle.ts:561–698](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/lifecycle/run-lifecycle.ts#L561-L698)

设想你部署了：

- 3 个 API 实例。
- 2 个 Worker 实例。
- 1 个 PostgreSQL 数据库。

这 5 个进程都可能尝试执行 `run_001`。

如何保证只有合法的执行者能够处理这个 Run？

Rakazo 使用数据库中的三个字段：

| 字段 | 含义 |
| --- | --- |
| `leaseOwner` | 当前执行者 |
| `leaseExpiresAt` | 执行权到期时间 |
| `leaseFence` | 单调递增的执行权版本号 |

其中，`leaseFence` 是最值得理解的字段。

### 8.1 第一次获得执行权

`claimRun()` 使用带状态、旧版本号、到期时间等条件的原子数据库更新，争抢执行权。

例如，API-A 成功取得执行权：

| 字段 | 争抢前 | 争抢成功后 |
| --- | --- | --- |
| status | queued | running |
| leaseOwner | null | API-A |
| leaseFence | 0 | 1 |
| leaseExpiresAt | null | 当前时间 + 5 分钟 |

这里有一个实际源码中的优化：普通用户的新聊天 Run 可以从 `queued` 直接原子更新为 `running`；其他情况可能先进入 `leased`，再进入 `running`。

之后，`startClaimedAttempt()` 会创建一条 Attempt 记录，标记 `fence=1`、`status=running`。

注意：在实际 Prisma schema 中，这个模型叫 **Attempt**，数据库表叫 `attempts`。前面使用 RunAttempt 是为了说明它的业务含义。

### 8.2 心跳续租

源码：

- [run-attempt.ts:451–487](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/lifecycle/run-attempt.ts#L451-L487)
- [run-lifecycle.ts:217–233](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/lifecycle/run-lifecycle.ts#L217-L233)

源码中的时间参数是：

| 参数 | 时间 |
| --- | --- |
| Run Lease 有效期 | 5 分钟 |
| 执行心跳间隔 | 60 秒 |

每隔 60 秒，持有执行权的进程尝试把租约到期时间延长到当前时间之后的 5 分钟。

例如，第一次领取租约的时间为 10:00，且进程正常运行：

| 时间（示例） | 操作 | leaseExpiresAt |
| --- | --- | --- |
| 10:00 | Claim Run | 10:05 |
| 10:01 | Heartbeat | 10:06 |
| 10:02 | Heartbeat | 10:07 |
| 10:03 | Heartbeat | 10:08 |

更新条件必须匹配 Run ID、`running` 状态、执行者以及 Fence。

续租失败时，运行中的执行尝试会被标记为失去执行权，并尝试中止。

### 8.3 进程崩溃后，为什么需要 Fence？

下面逐步模拟执行权转移。

**阶段一：API-A 持有执行权。**

API-A 定期续约，Attempt 1 正常运行。

**阶段二：API-A 进程崩溃，或暂时失去与数据库的连接。**

数据库仍保留原来的租约，但续约停止。数据库中的 Run 并不会因为进程退出自动变成 failed。

**阶段三：租约到期后，Worker-B 接管。**

Worker-B 获得新的执行权，Fence 增加到 2，旧执行尝试被标记为中断，并建立新的 Attempt。

**阶段四：旧进程恢复并试图提交结果。**

假设 API-A 只是暂时断开连接，现在又恢复了。它仍持有 Fence=1，因此带旧 Fence 的受保护的历史写入与完成操作会被拒绝。

**阶段五：Worker-B 完成任务。**

Worker-B 在事务中保存结果，Run 进入 completed，清除租约。

数据库中的简化状态变化如下。

| 阶段 | leaseOwner | leaseFence | Run.status | Attempt 1 | Attempt 2 |
| --- | --- | --- | --- | --- | --- |
| 正常执行 | API-A | 1 | running | running | 尚未创建 |
| A 崩溃（未过期） | API-A | 1 | running | running | 尚未创建 |
| B 接管 | Worker-B | 2 | running | interrupted | running |
| A 恢复并尝试写入 | Worker-B | 2 | running | interrupted | running |
| B 完成 | null | 2 | completed | interrupted | completed |
{: .rakazo-step-table data-rakazo-steps="Run 执行权转移"}

```mermaid
sequenceDiagram
    participant A as API-A
    participant D as PostgreSQL
    participant B as Worker-B
    A->>D: Claim Run with fence 1
    D-->>A: Lease granted
    A->>D: Heartbeat with fence 1
    Note over A,D: API-A disconnects, heartbeat stops
    Note over D,B: Lease expires
    B->>D: Claim expired Run
    D-->>B: Lease granted, fence 2
    B->>D: Create Attempt 2
    A->>D: Stale write using fence 1
    D-->>A: Reject protected write
    B->>D: Finalize using fence 2
    D-->>B: Run completed
```

这实际上是一个分布式系统中的 **Fencing Token（栅栏令牌）** 设计。

单纯使用一把有过期时间的锁，并不能彻底解决旧进程恢复后继续写数据的问题。Fence 则允许数据库区分新旧执行者。

不过，这不等于所有外部 Tool 操作都能保证严格的 exactly-once。例如某个外部服务已收到请求，但进程还没保存执行结果就崩溃，恢复时仍需要额外的幂等、效果记录和 Checkpoint 机制。

**理解检查：** Lease 允许其他进程在原执行者长期失联后尝试接管；Fence 则防止已经失去执行权的旧进程继续提交受保护的状态。两者分别解决不同的问题，不能简单互相替代。

## 9. Worker 如何发现崩溃的 Run？

还是这个文件：

[run-wakeup.ts:319–345](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/wakeups/run-wakeup.ts#L319-L345)

`RunWorkerHost` 在启动时进行扫描，然后默认每隔 **5 秒** 重新扫描。

[scanLane() 源码 L474–548](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/wakeups/run-wakeup.ts#L474-L548)

它查找以下类型的 Run：

- `queued`，并且已经达到执行时间。
- `leased` 或 `running`，但租约已经过期。
- `waiting_input` 或 `waiting_takeover`，并且达到了明确的唤醒时间。

同时过滤尚有其他资源阻塞的工作，并优先扫描交互任务，再扫描后台任务。

```mermaid
flowchart TD
    S["RunWorkerHost：启动时及每 5 秒扫描"] --> Q["查询已达到执行条件的 Run"]
    Q --> A["queued 且已到执行时间"]
    Q --> B["leased / running 且租约已过期"]
    Q --> C["waiting_input / waiting_takeover 且到达唤醒时间"]
    A --> F["过滤资源阻塞，优先交互任务"]
    B --> F
    C --> F
    F --> R["尝试启动或接管 Run"]
    R --> L["claimRunAttempt：原子争抢执行权"]
```

因此你可以发现，Rakazo 实际上使用 PostgreSQL 作为一个**持久化的工作状态机**。

即使某次唤醒通知丢失，已经提交到数据库的 Run 还是可以被 Worker 找到。

例如：

- API 在保存 Message 和 Run 后，还没有来得及调用 `wakeRun()` 就崩溃：已经持久化的 Run 可以由后续扫描发现。
- API 在执行 Run 的过程中崩溃：心跳停止，等待租约过期后，其他进程尝试接管。
- 多个 Worker 同时发现同一个 Run：发现任务不代表获得执行权，仍然必须通过数据库的 Claim 机制。

---

# 第四部分：构建上下文并执行 Agent

## 10. `assembleRunTurn()`：Agent 执行之前的准备工作

源码：[packages/adapters/src/runs/assembly/run-assembly.ts:32–214](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/assembly/run-assembly.ts#L32-L214)

获得 Run 执行权之后，并不能马上调用大模型。

Rakazo 需要先构建完整的运行上下文。

```mermaid
flowchart TD
    A["Run 记录：任务、Bot、用户、Space"] --> C["assembleRunTurn()"]
    B["历史消息与 Checkpoint"] --> C
    D["模型配置、Provider 与凭据"] --> C
    E["能力、工具、Connector、Skill"] --> C
    F["Computer：沙箱配置及访问能力"] --> C
    G["System Prompt 与任务指令"] --> C
    H["记忆、附件、关联内容"] --> C
    C --> T["AssembledTurn：完整的 Agent 执行上下文对象"]
```

主要调用顺序如下（部分操作并行执行）：

| 函数 | 作用 |
| --- | --- |
| `loadSavedTurn()` | 读取之前保存的执行现场 |
| `loadRunRecords()` | 加载业务记录 |
| `readThreadHistory()` | 读取会话历史 |
| `connectRun()` | 准备运行连接及上下文 |
| `startTurnModel()` | 选择并准备模型 |
| `prepareRunComputer()` | 准备 Computer 运行条件 |
| `resolveRunCapabilities()` | 确定可用能力 |
| `selectRunTools()` | 选择本次任务可用的工具 |
| `createRunContext()` | 创建 RunContext |
| `buildTurnPrompt()` | 构建 Prompt |
| `turnMayStillStart()` | 最后检查执行资格 |

最终返回 `AssembledTurn` 对象。

这里还涉及一个重要设计：**沙箱的懒加载。**

在 [run-computer.ts:75–106](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/assembly/run-computer.ts#L75-L106) 中，存在一个 `lazyRunComputer()` 函数。

通常情况下，准备 Computer 配置不等于启动一个沙箱。真正需要计算机资源时，才通过懒加载对象获取运行环境。

例如：

| 用户问题 | 是否一定要启动沙箱 |
| --- | --- |
| 你好 | 否 |
| 什么是 PostgreSQL？ | 否 |
| 帮我写一段 Python 代码 | 否 |
| 实际执行这段 Python 代码 | 通常需要 |
| 操作远程桌面 | 通常需要 |

这一设计能够降低大量普通对话产生的计算资源成本。

## 11. `runModelTurn()`：开始调用 Agent

源码：[packages/adapters/src/runs/turn/run-model-turn.ts:65–189](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/turn/run-model-turn.ts#L65-L189)

核心流程可以归纳为：

```text
modelTurnRequest()
    ↓
deps.runtime.run()
    ↓
consumeRunEvents()
    ↓
completeRun() / failRun()
```

注意这里使用的是 `deps.runtime`，而不是直接绑定 Pi Agent。

这意味着 Rakazo 的任务执行框架与 Agent Runtime 之间存在抽象层。

默认正常的 Pi 模型执行路径会进入：

[packages/adapters/src/runtime/pi/pi-runtime.ts](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runtime/pi/pi-runtime.ts)。

### 11.1 Pi Agent 的创建

[源码 L653–773](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runtime/pi/pi-runtime.ts#L653-L773)

这里通过 `new Agent()` 创建 Pi Agent，并注入：

- System Prompt。
- 模型及模型流式调用函数。
- 历史消息。
- 工具。
- Steering 处理逻辑。
- 每轮结束后的 Checkpoint 处理。

对于普通的首次执行，最终会调用 `agent.prompt()`；恢复执行则可能调用 `agent.continue()`。

对应源码：[pi-runtime-turn.ts:221–252](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runtime/pi/pi-runtime-turn.ts#L221-L252)。

### 11.2 Agent Loop 的概念模型

```mermaid
flowchart TD
    A["agent.prompt() 或 agent.continue()"] --> B["LLM 推理"]
    B --> C{"需要 Tool Call？"}
    C -->|是| D["Rakazo Tool：executeTool 回调"]
    D --> E["执行工具并返回结果"]
    E --> B
    C -->|否| F["返回最终回答"]
    F --> G["completeRun()"]
```

如果大模型决定调用工具，则 Rakazo 通过注入的 `executeTool` 回调进入自己的工具处理逻辑，工具结果再交还给 Agent Runtime。

这里我们暂时不深入 Tool Calling，因为第三课会专门研究这条链路。

## 12. 用户在执行过程中继续发送消息怎么办？

假设用户先发送：

> 帮我分析最近一个月的股票走势。

Agent 还在工作时，用户又发送：

> 只分析半导体行业。

对于允许引导的同一用户活跃 Run，Rakazo 不必重新建立一个 Agent。

它可以通过 `SteeringMessage` 表保存后续消息：

1. 用户发送第一条消息，创建 Run。
2. Agent 开始调用模型和工具。
3. 用户发送补充消息，API 保存 Message 和 SteeringMessage。
4. Pi Agent 准备下一轮模型请求时领取 SteeringMessage。
5. 新的用户指令加入上下文，原 Run 继续执行。

```mermaid
sequenceDiagram
    participant U as Client
    participant A as API
    participant D as PostgreSQL
    participant P as Pi Agent
    participant M as LLM
    U->>A: Analyze stock market trends
    A->>D: Save Message and create Run
    A->>P: Start Run
    P->>M: Model request for original task
    U->>A: Focus only on semiconductors
    A->>D: Save Message and SteeringMessage
    M-->>P: Current turn output
    P->>D: Claim eligible SteeringMessage
    D-->>P: New user instruction
    P->>M: Next request with steering context
```

消费引导消息的相关源码：

- [run-model-turn.ts:566–591](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/turn/run-model-turn.ts#L566-L591)：`claimSteering`。
- [run-turn-images.ts:367](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/turn/run-turn-images.ts#L367)：`claimRunSteering()`。
- [pi-runtime.ts:731–764](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runtime/pi/pi-runtime.ts#L731-L764)：`prepareNextTurnWithContext` 回调。

需要注意，Steering 不一定会立即中断正在进行的模型请求，而是可以在下一轮模型调用中生效。

---

# 第五部分：流式响应、任务完成及状态变化

## 13. Rakazo 如何向客户端返回流式内容？

普通的 Chat API 通常是：

```text
HTTP Request → LLM → SSE Response
```

而 Rakazo 将消息发送接口与响应订阅接口分离：

```mermaid
flowchart TD
    C["Web / Mobile 客户端"] --> S["threads.send：发送消息"]
    S --> R["创建并启动 Run"]
    R --> A["Agent Runtime"]
    A --> E["执行事件：Event / Realtime"]
    E --> T["threads.subscribe：订阅执行事件"]
    T --> C
```

前端源码：

- [use-composer-actions.ts:783–784](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/apps/web/src/pages/shell/composer/use-composer-actions.ts#L783-L784)：发送消息。
- [use-thread-sync.ts:581–583](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/apps/web/src/pages/shell/chat/use-thread-sync.ts#L581-L583)：订阅会话事件。

后端的事件消费函数是：

[packages/adapters/src/runs/turn/run-turn.ts:54–230](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/turn/run-turn.ts#L54-L230)。

`consumeRunEvents()` 采用异步迭代器消费 Agent Runtime 事件。

| Runtime Event | Rakazo 的处理 |
| --- | --- |
| text | 处理流式文本 |
| thinking | 更新推理活动状态 |
| tool | 处理工具调用活动 |
| steered | 处理新增引导消息 |
| ask | 暂停执行，等待用户回答 |
| takeover | 暂停执行，等待用户接管 |
| checkpoint | 保存模型执行现场 |
| yielded | 将 Run 交还供后续执行 |
| usage | 记录模型使用量 |
| done | 处理执行结束 |

这样设计最大的好处是：**客户端的 HTTP 请求生命周期，不必等同于 Agent 的生命周期。**

用户关闭网页、手机断网或者更换设备，都不必直接导致 Run 停止。

## 14. 完成 Run

源码：

- [run-complete.ts:94–205](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/lifecycle/run-complete.ts#L94-L205)
- [packages/db/src/threads/events.ts:816–928](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/db/src/threads/events.ts#L816-L928)

Agent 正常结束后，调用 `completeRun()`，最终通过 `finalizeRun()` 完成数据库事务：

1. 验证当前执行者及 Fence。
2. 更新 Run 为 `completed`。
3. 写入完成时间并清除租约。
4. 更新 Attempt 为 `completed`。
5. 保存最终的 Bot 消息（如果存在）。
6. 写入完成事件。
7. 提交事务后通知客户端。

### 14.1 Run 状态机

```mermaid
flowchart TD
    Q["queued"] --> L["leased"]
    L --> R["running"]
    Q -.->|新聊天快速路径| R
    R --> I["waiting_input"]
    R --> T["waiting_takeover"]
    I -.->|回答后恢复| Q
    T -.->|接管结束后恢复| Q
    R --> C["completed"]
    R --> F["failed"]
    R --> X["cancelled"]
```

主要状态转换示意，省略部分取消、失败重试、重新排队及直接完成等特殊路径。

完整的状态转换定义可以查看 [packages/core/src/runs/run-state.ts:98–133](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/core/src/runs/run-state.ts#L98-L133)。

### 14.2 从数据角度理解整个过程

| 对象 | 关键字段 |
| --- | --- |
| messages | threadId、runId、role、seq、clientNonce |
| runs | status、trigger、prompt、userId、spaceId、threadId、wakeAt、leaseOwner、leaseFence、leaseExpiresAt |
| attempts | runId、fence、status、startedAt、finishedAt、error |
| events | threadId、seq、type、runId、payload |

以一个没有发生故障的普通私聊 Run 为例：

| 阶段 | Run.status | Attempt.status | 数据变化 |
| --- | --- | --- | --- |
| 用户消息提交 | queued | 尚未创建 | Message、Run、Event |
| 唤醒 | queued 或开始执行 | 尚未创建或开始创建 | 记录 wakeAt |
| 取得执行权 | running（可能经过 leased） | running | Lease、Fence、Attempt |
| Agent 执行 | running | running | 活动事件、Checkpoint、使用量等 |
| 正常结束 | completed | completed | 最终消息、完成时间、完成事件；清除租约 |

## 15. Checkpoint：任务真的可以从中断处恢复吗？

Rakazo 不会把一个运行中的 Node.js 进程完整保存下来。

它保存的是 Agent 的可恢复执行状态，例如：

- 当前模型信息。
- System Prompt。
- 已执行的历史消息。
- 已有的工具调用及工具结果。
- 尚待处理的工具调用。
- 当前回复状态。

一个非常值得注意的实现细节是：

**实际的 Runtime Checkpoint 数据不只是保存在 `runs.checkpoint` 字段里。**

完整的运行现场通过 `saveRunTurnCheckpoint()` 保存于 `external_effects` 表，记录的 `kind` 为 `runtime_checkpoint`。

源码：[packages/db/src/runs/run-turn-checkpoint.ts:87–125](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/db/src/runs/run-turn-checkpoint.ts#L87-L125)。

恢复时重新创建 Agent，并读取保存的执行状态，尽可能从上一个有效 Checkpoint 继续。如果在某个模型请求或工具调用执行过程中被强制中断，这个尚未完成的步骤仍可能需要重试。

```mermaid
flowchart TD
    A["旧执行进程运行 Agent"] --> B["保存 Runtime Checkpoint"]
    B --> C["external_effects: runtime_checkpoint"]
    A --> D["进程中断"]
    D --> E["Lease 到期，其他进程接管"]
    E --> F["重新创建 Agent"]
    C --> G["加载最后一个有效 Checkpoint"]
    F --> G
    G --> H["继续执行或重试尚未完成的步骤"]
```

因此，Run 并不是操作系统意义上能够完整序列化和恢复的进程；它恢复的是持久化的应用层状态。

---

# 六、完整时序图

将本课所有知识串联起来：

```mermaid
sequenceDiagram
    participant U as Client
    participant A as API
    participant D as PostgreSQL
    participant R as RunStarter
    participant E as RunExecutor
    participant P as Pi Agent
    participant M as LLM

    U->>A: threads.send
    A->>D: Lock Thread and begin writes
    A->>D: Insert Message, Run, Event
    D-->>A: Commit
    A->>R: wakeRun
    R->>D: Update wakeAt
    R->>E: continueRun asynchronously
    A-->>U: Send receipt and runId
    E->>D: Claim lease, advance fence
    E->>D: Create Attempt
    E->>E: Assemble context
    E->>P: runtime.run
    P->>M: Model request
    loop Agent loop
        M-->>P: Text or tool calls
        P->>E: Runtime events and tool requests
        E->>D: Save progress and checkpoints
        D-->>U: Events via realtime subscription
        P->>M: Tool result and next request, if needed
    end
    E->>D: Finalize Run and Attempt
    D-->>U: Completion via realtime subscription
```

这是正常成功路径的简化时序。实际的 HTTP 返回、执行启动及事件消费之间存在并发关系，不要求每一步都严格串行。图中 PostgreSQL 到 Client 的事件箭头代表经服务端订阅与 realtime 通知交付，并非客户端直接连接数据库。

为便于逐段理解，在窄屏上可分别查看下面三个时序图。

## 分段时序图一：消息提交与唤醒

```mermaid
sequenceDiagram
    participant U as Client
    participant A as API
    participant D as DB
    participant R as RunStarter
    U->>A: threads.send
    A->>D: Lock and save
    D-->>A: Commit, queued Run
    A->>R: wakeRun
    R->>D: Update wakeAt
    A-->>U: Send receipt
```

## 分段时序图二：Run 领取与 Agent 启动

```mermaid
sequenceDiagram
    participant R as RunStarter
    participant E as Executor
    participant D as DB
    participant P as Pi Agent
    R->>E: continueRun
    E->>D: Claim lease and fence
    E->>D: Create Attempt
    E->>E: assembleRunTurn
    E->>P: runtime.run
```

## 分段时序图三：Agent Loop、事件与完成

```mermaid
sequenceDiagram
    participant P as Pi Agent
    participant M as LLM
    participant E as Executor
    participant D as DB
    loop Agent loop
        P->>M: Model request
        M-->>P: Text or tool call
        P->>E: Runtime events
        E->>D: Progress and checkpoint
    end
    E->>D: Finalize Run and Attempt
```

---

# 七、动手实验：观察数据库的真实变化

既然已经有开发经验，建议不要只看源码，最好在自己的 Rakazo 测试环境中实际观察。

可以使用 Beekeeper Studio 或 psql 连接自己的测试数据库。

数据库 Schema 位于 [packages/db/prisma/schema.prisma:1740–1862](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/db/prisma/schema.prisma#L1740-L1862)。

## 实验一：跟踪普通 Run

发送一条消息：

> 你好，请介绍一下你自己。

然后通过 PostgreSQL 客户端执行以下只读 SQL。

```sql
SELECT
    id,
    "sourceMessageId",
    status,
    trigger,
    "leaseOwner",
    "leaseFence",
    "leaseExpiresAt",
    "wakeAt",
    "startedAt",
    "firstResponseAt",
    "completedAt"
FROM runs
ORDER BY "createdAt" DESC
LIMIT 10;
```

观察是否出现 `queued → running → completed` 的状态变化。

由于普通聊天执行很快，可能来不及看到 `queued`，这是正常情况。

## 实验二：查看执行尝试

使用刚刚获得的 Run ID：

```sql
SELECT
    id,
    "runId",
    fence,
    status,
    "startedAt",
    "finishedAt",
    error
FROM attempts
WHERE "runId" = '替换为真实RunID'
ORDER BY "startedAt";
```

对照 Run 的 `leaseFence` 和 Attempt 的 `fence`。

正常情况下，一个成功的全新 Run 可能只有一次 Attempt；在重试或接管后，可以观察同一个 Run 对应多个 Attempt 的情况。

## 实验三：观察任务恢复

仅在你的开发测试环境中操作。

1. 发起一个需要较长时间的任务。
2. 查询当前 `leaseOwner` 和 `leaseExpiresAt`。
3. 强制结束实际执行该任务的进程。
4. 保持其他 Worker 正常运行。
5. 观察租约到期后的 Run 和 Attempt 状态变化。
6. 检查 `leaseFence` 是否增加。

如果是正常优雅退出而非进程崩溃，Rakazo 可能主动移交任务，不必等到五分钟租约到期。

实验要验证的是：恢复后是否继续使用原来的 Run ID，而不是因为进程退出就创建了新的逻辑 Run。

## 可选实验：查看唤醒机制的单元测试

在已经安装项目依赖的源码仓库中，可参考既有测试：

```bash
pnpm exec vitest run packages/adapters/src/runs/wakeups/run-wakeup.test.ts
```

如果本地切换了其他版本，以该版本实际测试文件和项目测试命令为准。

---

# 八、本课学习检查

先独立完成以下五道题，再展开每题的答案。

## 第 1 题

用户连续发送两次相同 nonce 的请求，Rakazo 如何避免重复创建 Run？

- A. 依靠 LLM 判断。
- B. clientNonce 与发送回执查询。
- C. 依靠 Sandbox 锁。

<details markdown="1">
<summary>查看答案与解析</summary>

**答案：B。**

`replayExistingSend()` 会检查已经保存的发送记录，并复用原有结果。

</details>

## 第 2 题

默认直接调度模式下，普通聊天 Run 首先在哪里启动？

- A. 产生该 Run 的进程。
- B. 独立用户沙箱。
- C. 必须等待 Graphile Worker。

<details markdown="1">
<summary>查看答案与解析</summary>

**答案：A。**

RunStarter 在产生任务的进程中异步启动，必要时再移交。

</details>

## 第 3 题

如果旧执行进程恢复后试图写入结果，哪个字段可以区分新旧执行权？

- A. threadId。
- B. taskId。
- C. leaseFence。

<details markdown="1">
<summary>查看答案与解析</summary>

**答案：C。**

`leaseFence` 随执行权转移递增，旧 Fence 的受保护写入会被拒绝。

</details>

## 第 4 题

用户关闭浏览器后，正在执行的 Run 会怎样？

- A. 一定被取消。
- B. 可以继续执行。
- C. 一定重新创建。

<details markdown="1">
<summary>查看答案与解析</summary>

**答案：B。**

Run 独立于发送请求和客户端订阅，关闭客户端不等同于取消任务。

</details>

## 第 5 题

普通对话是否一定需要启动 Sandbox？

- A. 是。
- B. 否。

<details markdown="1">
<summary>查看答案与解析</summary>

**答案：B。**

Agent Runtime 和 Computer Runtime 分离，计算机环境可以按需启动。

</details>

### 思考题

如果你打算使用 FastAPI 和 PostgreSQL 自己实现一套类似的 Run Engine：

1. 如何保证 Message 与 Run 不会只保存其中一个？
2. 如何避免两个 API 实例为同一个空闲 Thread 同时创建新 Run？
3. 如果数据库写入成功，但负责执行的 API 紧接着崩溃了，需要哪个组件负责恢复？
4. 如果旧 Worker 恢复连接后试图提交结果，为什么只依赖带过期时间的锁还不够？
5. 如果 Agent 正在请求 LLM 时服务崩溃，是否可以精确地从上一个生成的 token 恢复？

这些问题串联了幂等、数据库事务、直接调度、Lease 与 Fence、Checkpoint 等本课最重要的知识点。

---

# 九、本课最重要的结论

如果以后打算自己实现一个类似 Rakazo 的系统，今天最值得借鉴的是这六个设计：

1. **Message、Run、Attempt 分离。**
2. **消息与任务的原子持久化。**
3. **直接调度与持久化恢复结合。**
4. **Lease + Fence 分布式执行权控制。**
5. **HTTP 请求与 Agent 执行生命周期分离。**
6. **Agent Runtime 与 Sandbox Runtime 分离。**

用一句话概括 Rakazo 的 Run Engine：

> 它将用户发来的消息转换为一个持久化的逻辑任务，在合适的服务进程中快速启动执行，以数据库 Lease、Fence 和 Attempt 管理执行权，并利用 Checkpoint、扫描恢复及事件交付等机制，让 AI 工作任务不再依附于一次 HTTP 请求。

本课依据固定 GitHub commit 的源码分析整理；尚未实际部署该版本进行故障注入和运行时验证。图中的数据、时序和实验场景属于教学示例，并非对所有异常分支的穷尽描述。

---

## 第三课预告：Pi Agent Loop 的底层执行原理

重点研究大模型如何选择工具、Tool Call 如何交给 Rakazo 执行、工具结果如何重新进入模型上下文，以及 Agent 如何决定继续执行还是结束任务。

[上一篇：第 1 课](/rakazo/01-architecture.html) | [课程目录](/rakazo/) | [下一篇：第 3 课](/rakazo/03-pi-agent.html)
