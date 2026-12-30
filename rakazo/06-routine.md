---
title: "Rakazo 源码学习 · 第六课：Routine 定时任务与后台执行系统"
layout: default
permalink: /rakazo/06-routine.html
---

# Rakazo 源码学习 · 第六课：Routine 定时任务与后台执行系统

- 学习版本：[Rakazo commit 74b5350a](https://github.com/elie222/rakazo/tree/74b5350a1f6db16e5d8b495fa7d510e21c377929)
- 完整 commit：`74b5350a1f6db16e5d8b495fa7d510e21c377929`
- 建议学习时间：120 分钟
- 学习方式：源码精读、流程分析、数据库观察和动手实验

前面几课我们学习的主要是用户发送消息之后，Agent 如何被动地执行任务。

**这一课，我们学习 Rakazo 如何在没有用户在线、没有用户发送消息，甚至沙箱已经关闭的情况下，主动执行任务。**

这也是你之前考虑使用 Hermes + Boat 实现多租户 AI Agent 服务时，面临的一个非常重要的架构问题。

## 一、本课学习路线

- [ ] **Routine 与 Cron**：定时规则如何保存、计算下一次执行时间。
- [ ] **Graphile Worker**：PostgreSQL 持久化任务队列、任务领取与调度。
- [ ] **后台 Run**：任务触发、事务认领、去重、Agent 执行。
- [ ] **沙箱按需唤醒**：Agent 控制面与计算环境的解耦。
- [ ] **主动消息**：没有用户请求时，如何向用户交付结果。
- [ ] **失败重试与故障恢复**：Worker 崩溃、模型限流、任务重复触发的处理。

---

## 二、首先理解 Routine 的本质

假设用户对 Rakazo 说：

> 每天上午 9 点，检查竞争对手的网站价格，如果发生变化就通知我。

这不是简单地在 Linux 沙箱里面写一个 `crontab`。

Rakazo 将它保存为一个独立的业务对象：**Routine**。

Routine 本质上是：

> 持久化的 Agent 指令 + 触发条件 + 执行配置 + 下一次执行时间。

```mermaid
flowchart TD
    R["Routine：每天 9 点检查竞争对手<br/>Prompt · Cron · Timezone · nextRunAt"]
    R --> A["第 1 天 09:00<br/>Run 1：独立执行"]
    R --> B["第 2 天 09:00<br/>Run 2：独立执行"]
    R --> C["第 3 天 09:00<br/>Run 3：独立执行"]
```

一个 Routine 可以产生很多个 Run。

| 对象 | 职责 |
|---|---|
| Routine | 定义未来应该执行什么 |
| Background Job | 定义服务端什么时候处理某项工作 |
| Run | 记录某一次 Agent 执行 |
| Message | 保存 Agent 与用户之间的消息 |
| Computer | 提供命令、浏览器、文件等实际执行环境 |

这五个概念必须严格区分。

Routine 并不是一个一直在运行的 Agent 进程。它也不要求一个沙箱一直保持运行。

Rakazo 的 [Routine 功能文档](https://github.com/elie222/rakazo/blob/74b5350a/docs/routines.md) 中还介绍了其他触发方式：

- Cron 定时触发
- 一次性提醒
- 文件、命令输出、MCP 工具结果变化
- Webhook
- GitHub 事件
- 邮件
- Slack 消息

本课主要研究时间驱动的 Routine，并补充变化检测的执行原理。

---

## 三、Routine 的数据库设计

源码：[packages/db/prisma/schema.prisma](https://github.com/elie222/rakazo/blob/74b5350a/packages/db/prisma/schema.prisma)

以下是实际 `Routine` 模型中的核心字段，省略了 Prisma 关系以及部分辅助字段。

```prisma
model Routine {
  id                 String
  spaceId            String
  botId              String
  userId             String
  threadId           String?

  name               String
  prompt             String
  crons              String[]
  timezone           String    @default("UTC")

  active             Boolean   @default(false)
  notify             Boolean   @default(true)
  inChat             Boolean   @default(false)
  sendToMessagingApp Boolean   @default(true)

  watch              Json?
  watchState         Json?

  lastRunAt          DateTime?
  nextRunAt          DateTime?
  endsAt             DateTime?

  accountFailures    Int       @default(0)
  failurePausedAt    DateTime?
  failurePaused      Boolean   @default(false)

  @@index([active, nextRunAt])
  @@map("routines")
}
```

重点理解下面这些字段：

| 字段 | 实际作用 |
|---|---|
| `spaceId` | 多租户空间隔离 |
| `botId` | 由哪个 Bot 执行 |
| `userId` | 以哪个用户的身份执行 |
| `prompt` | 每次执行时交给 Agent 的任务指令 |
| `crons` | 一个或多个时间规则 |
| `timezone` | 计算用户本地时间 |
| `active` | 是否启用 |
| `nextRunAt` | 下一次调度的具体时间 |
| `lastRunAt` | 最近一次调度认领的时间 |
| `inChat` | 在聊天内执行，还是作为独立后台任务执行 |
| `watchState` | 上次变化检测的状态 |
| `sendToMessagingApp` | 是否向已连接的消息应用交付结果 |
| `accountFailures` | 模型账户类失败的累计次数 |

特别注意：

```prisma
@@index([active, nextRunAt])
```

这个索引使得服务端可以高效查询启用状态、指定时间范围内的 Routine。

**Routine 的调度状态保存在 PostgreSQL 中，而不是只保存在某台服务器的运行内存中。**

因此，应用重启不会天然导致用户配置的定时任务消失。

---

## 四、创建一个定时任务的实际源码流程

Rakazo 有两个主要创建入口。

### 4.1 用户通过界面创建

源码文件：

- [apps/api/src/routes/routines.ts](https://github.com/elie222/rakazo/blob/74b5350a/apps/api/src/routes/routines.ts)
- [apps/api/src/routines/routines.ts](https://github.com/elie222/rakazo/blob/74b5350a/apps/api/src/routines/routines.ts)

关键调用链：

```text
Routine 创建接口
  ├── assertRoutineSchedule()
  ├── routineNextRunAt()
  │     └── nextRoutineDate()
  │           └── nextCronDateAcrossStrict()
  ├── routineRowData()
  ├── prisma.routine.create()
  └── announceRoutine()
        └── jobs.enqueue(routineWakeupJob(...))
```

这部分主要完成三件事情：

1. 验证用户输入的调度规则。
2. 计算下一次执行时间，并保存 Routine。
3. 发布一个未来执行的 `routine.wakeup` Job。

### 4.2 用户通过聊天创建

例如，用户对 Agent 说：

> 每天上午 9 点提醒我检查网站访问量。

Agent 可以调用内置工具 `schedule_create`。

源码：[packages/adapters/src/tools/schedule-tools.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/tools/schedule-tools.ts#L218)

关键函数：

```typescript
createScheduleFromTool()
```

它负责解析调度配置、保存 Routine，并调用：

```typescript
await deps.jobs.enqueue(
  routineWakeupJob(row.id, wakeAt)
);
```

所以我们前面第三课学习的 Tool Calling，现在又有了一个新的用途：**当前 Agent Run 可以通过工具，安排未来的 Agent Run。**

这里还处理了一个异常场景：聊天创建路径中，如果任务发布失败，会将新建 Routine 设置为不启用，避免告诉用户任务已经成功安排，实际上却没有正确调度。

### 4.3 创建时序图

```mermaid
sequenceDiagram
    participant U as User
    participant A as API / Agent Tool
    participant C as Cron Calculator
    participant P as PostgreSQL
    participant G as Graphile Worker

    U->>A: 每天上午9点检查网站
    A->>C: 验证Cron、计算nextRunAt
    C-->>A: 下一次执行时间
    A->>P: INSERT routines
    P-->>A: routineId
    A->>G: enqueue routine.wakeup
    G->>P: 持久化Job和run_at
    A-->>U: 定时任务创建成功
    Note over G,P: 等待执行时间到达
```

创建完成后，假设数据库记录如下：

```json
{
  "id": "routine_001",
  "name": "检查网站访问量",
  "prompt": "检查昨天网站的访问量并生成摘要",
  "crons": ["0 9 * * *"],
  "timezone": "Asia/Shanghai",
  "active": true,
  "lastRunAt": null,
  "nextRunAt": "2026-12-31T01:00:00.000Z"
}
```

这是教学示例记录，不是真实用户数据库中的数据。

此时：

- 没有开始调用模型。
- 没有产生这次定时任务的 Run。
- 没有因为创建 Routine 而启动沙箱。
- 只有 Routine 配置与未来的调度 Job 被保存。

---

## 五、Cron 调度是如何实现的？

源码：[packages/core/src/routines/schedule.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/core/src/routines/schedule.ts)

Rakazo 使用 `croner` 库处理 Cron 表达式。

```typescript
import { Cron } from "croner";
```

但它并不是给每一个用户的 Routine 都启动一个长期运行的 Cron 进程。

**Cron 在这里的主要功能是计算下一次应该运行的时间。真正的任务唤醒交给持久化的 Job 调度系统。**

### 5.1 常见 Cron 表达式

| 表达式 | 含义 |
|---|---|
| `0 9 * * *` | 每天上午 9 点 |
| `0 9 * * 1-5` | 工作日上午 9 点 |
| `*/5 * * * *` | 每 5 分钟 |
| `0 */2 * * *` | 每 2 小时 |
| `0 9 1 * *` | 每月 1 日上午 9 点 |
| `@once` | Rakazo 自定义的一次性任务标记 |

`@once` 不能和其他 Cron 规则混用。这个版本的一次性任务通过聊天创建。

### 5.2 三个非常重要的时间概念

```mermaid
flowchart LR
    A["09:00<br/>scheduledFor<br/>计划时间"] -->|"调度延迟 3 分钟"| B["09:03<br/>实际执行"]
    B --> C["10:00<br/>nextRunAt<br/>下一次时间"]
```

在源码中：

- `scheduledFor`：本次原计划触发的时间。
- `Date.now()`：当前实际时间。
- `nextRunAt`：下一次计划触发的时间。

关键函数包括：

```typescript
nextCronDateAcrossStrict()
nextRoutineRunDate()
nextRoutineRunDateAcross()
nextDayIntervalDate()
```

### 5.3 服务停止几个小时，会补跑所有错过的任务吗？

源码的一个关键设计是：

```typescript
const from = new Date(
  Math.max(anchor.getTime(), now.getTime())
);
```

计算下一次任务时间时，考虑计划时间和当前实际时间中较晚的那个。

例如，某 Routine 每小时执行一次：

- 服务器计划 09:00 执行。
- Worker 停止运行。
- 服务器 12:35 恢复。
- 在 Routine 仍然有效且没有其他阻塞条件时，处理已到期的任务。
- 下一次时间推进到 13:00。

通常不会为 09:00、10:00、11:00、12:00 各创建一个历史补跑 Run。

这样可以避免服务器恢复时，大量积压定时任务同时调用模型，造成成本和并发压力骤增。

另一个细节是：对于单条非整除的间隔规则，例如每 7 分钟，Rakazo 使用 `nextRoutineRunDate()` 保持以计划触发时间为锚点的间隔，而不是简单地在每个整点重新开始计数。

---

## 六、Graphile Worker：真正的后台调度系统

这部分是本课的核心。

### 6.1 Graphile Worker 是什么？

Graphile Worker 是一个基于 PostgreSQL 的后台任务队列。

Rakazo 使用它处理的不仅是 Routine，还有：

| Job 名称 | 用途 |
|---|---|
| `routine.wakeup` | 唤醒定时任务 |
| `routine.retry` | 安排失败 Routine 的再次执行 |
| `computer.sleep` | 检查并休眠空闲的 Computer |
| `computer.checkpoint` | 保存工作环境 |
| `messaging.reply` | 外部消息回复的交付补偿 |
| `messaging.send` | 实际发送外部消息 |
| `history.compact` | 历史上下文压缩 |
| `memory.retain-turn` | 记忆保存 |
| `approval.expire` | 审批超时处理 |

Job 定义位于：

[packages/adapter-kit/src/background-jobs.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapter-kit/src/background-jobs.ts)

注意 `adapter-kit` 的设计：它定义任务协议和接口，而具体的 Graphile Worker 实现放在 `adapters` 中。

### 6.2 Routine Job 实际长什么样？

实际源码：

```typescript
export function routineWakeupJob(
  routineId: string,
  scheduledFor: Date
): BackgroundJob {
  return {
    name: "routine.wakeup",
    payload: {
      routineId,
      scheduledFor: scheduledFor.toISOString(),
    },
    availableAt: scheduledFor,
    replaceKey: routineJobKey(routineId),
  };
}
```

其中：

```typescript
export function routineJobKey(routineId: string): string {
  return `routine:${routineId}`;
}
```

因此对于前面的 Routine，Job 的逻辑内容是：

```json
{
  "name": "routine.wakeup",
  "payload": {
    "routineId": "routine_001",
    "scheduledFor": "2026-12-31T01:00:00.000Z"
  },
  "availableAt": "2026-12-31T01:00:00.000Z",
  "replaceKey": "routine:routine_001"
}
```

最重要的设计是 **Job Key**。

同一个 Routine 更新执行时间时，可以通过相同的 `replaceKey` 替换原来的待执行 Job，而不需要不断创建新的定时器。

### 6.3 GraphileJobPublisher

源码：[packages/adapters/src/runs/wakeups/wakeup.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runs/wakeups/wakeup.ts#L55)

核心类：

```typescript
class GraphileJobPublisher implements JobPublisher, JobQueueOrder
```

其 `enqueue()` 最终调用 Graphile Worker：

```typescript
await utils.addJob(task, wrapJobPayload(job.payload), {
  runAt: job.availableAt,
  jobKey: job.replaceKey,
  maxAttempts: job.maxAttempts,
  // 省略其他可选配置
});
```

字段映射关系：

| Rakazo Job | Graphile Worker |
|---|---|
| `name` | task identifier |
| `payload` | payload |
| `availableAt` | `run_at` |
| `replaceKey` | job key |
| `maxAttempts` | `max_attempts` |

Rakazo 还实现了 `enqueueIn(tx, job)`，允许在同一个 PostgreSQL 事务内更新业务记录和写入 Graphile Job。

这是使用同一个数据库作为业务存储与任务队列的一个重要优势。

### 6.4 Worker 进程启动

源码：

- [apps/worker/src/index.ts](https://github.com/elie222/rakazo/blob/74b5350a/apps/worker/src/index.ts)
- [packages/adapters/src/runs/wakeups/wakeup.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runs/wakeups/wakeup.ts#L691)

Worker 启动时创建 `GraphileJobPublisher`、`RunWorkerHost`、Reconciler，以及 `createReservedGraphileJobWorkerHost()`。

该版本的 Graphile Worker 还对工作负载做了隔离：

| 工作池 | 并发配置 |
|---|---:|
| 交互式 Run 兼容任务 | 默认 4，可配置 |
| 后台 Run 兼容任务 | 1 |
| 调度及维护任务 | 100 |

底层 Graphile Host 的默认轮询间隔为 500 毫秒。

这些是该版本的 **Graphile 工作池参数**，不是 Rakazo 整个 Agent 系统的最大并发 Run 数量。

为什么需要隔离？因为 Agent 可能执行十几分钟，而定时调度、休眠、消息发送等工作通常不应该等这些长任务完成才能运行。

### 6.5 一个非常容易误解的设计

在这个固定版本中，**Routine 的唤醒走 Graphile Worker，但新 Run 通常不是通过 Graphile Worker 排队后才开始执行的。**

源码中的 `RunJobPublisher` 专门拦截 `run.continue`，让创建或唤醒 Run 的进程直接启动它，由 PostgreSQL 中持久化的 Run 记录和恢复机制提供可靠性。

```mermaid
flowchart TD
    J["JobPublisher<br/>统一的后台工作发布接口"]
    J --> A["普通后台 Job<br/>routine.wakeup"]
    J --> B["Agent 执行 Job<br/>run.continue"]
    A --> G[GraphileJobPublisher]
    G --> Q[PostgreSQL Job 队列]
    B --> R[RunJobPublisher]
    R --> S[RunStarter 直接启动]
```

这个设计能够减少 Agent Turn 启动时的队列等待，并避免长时间 Agent 执行占用普通调度作业的处理能力。

---

## 七、时间到达后：Routine 如何转换成 Run？

这一部分建议你重点阅读，因为它包含 Rakazo 调度系统最重要的并发控制逻辑。

核心源码：

[packages/adapters/src/runs/assembly/run-routines.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runs/assembly/run-routines.ts)

核心函数：

```typescript
wakeRoutine(deps, routineId, scheduledFor)
```

### 7.1 Job Handler 接收到任务

源码：[packages/adapters/src/runs/wakeups/background-job-handlers.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runs/wakeups/background-job-handlers.ts#L407)

Worker 注册了 `routine.wakeup` 的处理函数，内部调用：

```typescript
await deps.executor.wakeRoutine(
  payload.routineId,
  payload.scheduledFor
);
```

这里会根据 Routine 确定所属 Space 和用户身份，再进入相应的租户执行上下文。

不是直接拿着系统管理员身份执行用户的任务。

### 7.2 检查任务是否仍然有效

`wakeRoutine()` 首先从数据库读取 Routine。

然后检查：

```typescript
if (
  !routine?.active ||
  routine.space?.deletingAt ||
  routine.space?.pausedAt ||
  routine.nextRunAt?.getTime() !== scheduledAt.getTime()
) {
  return;
}
```

最后一个条件非常关键。

假设：

1. 用户配置每天 09:00 执行。
2. 用户随后改为 10:00 执行。
3. 旧的 09:00 Job 因为并发或其他原因仍然到达 Worker。

Worker 会发现：

```text
Job.scheduledFor = 09:00
Routine.nextRunAt = 10:00
```

时间不匹配，直接退出。

**Job 只是唤醒信号，Routine 数据库记录才是最终的状态依据。**

源码还会检查 Bot 是否归档、用户是否停用、用户是否仍具备相应权限，以及 Routine 是否已超过结束日期。

### 7.3 使用事务认领本次执行

下面是对实际源码的简化，保留了关键逻辑：

```typescript
const claimed = await prisma.$transaction(async (tx) => {
  const updated = await tx.routine.updateMany({
    where: {
      id: routine.id,
      active: true,
      nextRunAt: scheduledAt,
      // 实际代码还有用户、配置、Bot 等校验
    },
    data: {
      lastRunAt: new Date(),
      nextRunAt,
    },
  });

  if (updated.count !== 1) {
    return null;
  }

  return tx.run.create({
    data: {
      spaceId: routine.spaceId,
      botId: routine.botId,
      userId: routine.userId,
      threadId: thread.id,
      prompt: routinePrompt,
      status: "queued",
      trigger: "routine",
      routineId: routine.id,
      clientNonce: timerNonce,
    },
  });
});
```

这里同时完成两项数据库操作：

1. 将 Routine 的下一次执行时间向前推进。
2. 创建本次对应的 Run。

两项操作在同一个事务中完成。

否则可能出现 Routine 的时间已经推进，但进程在创建 Run 前崩溃，导致本次任务永久丢失的问题。

### 7.4 两个 Worker 同时收到任务会怎么样？

以下模拟两个 Worker 同时尝试认领 09:00 到期的 Routine。

```mermaid
sequenceDiagram
    participant A as Worker A
    participant D as PostgreSQL
    participant B as Worker B
    Note over D: nextRunAt = 09:00
    A->>D: UPDATE WHERE nextRunAt = 09:00
    B->>D: UPDATE WHERE nextRunAt = 09:00
    D-->>A: updated.count = 1
    A->>D: 创建 Run A，同事务提交
    Note over D: nextRunAt = 10:00
    D-->>B: updated.count = 0
    Note over B: 直接退出，不创建 Run
```

| 步骤 | Routine.nextRunAt | Worker A | Worker B | 已创建 Run |
|---|---|---|---|---:|
| 初始 | 09:00 | 等待认领 | 等待认领 | 0 |
| A 成功 | 10:00 | updated.count = 1，创建 Run A | 等待认领 | 1 |
| B 尝试 | 10:00 | 已完成认领 | updated.count = 0，退出 | 1 |
{: .rakazo-step-table data-rakazo-steps="并发认领 Routine"}

这种基于数据库旧值条件进行更新的方式，可以理解为 Compare-And-Set（CAS）。

不需要为每个 Routine 创建一个 Redis 分布式锁。

除此之外，Rakazo 还设置了数据库唯一约束：

```prisma
@@unique([spaceId, clientNonce])
```

对于周期性定时任务，其 nonce 由以下函数生成：

```typescript
routineTimerNonce(routineId, scheduledFor)
```

格式为：

```text
routine-timer:<routineId>:<scheduledFor>
```

所以，即使调度时间被修改后又回到了一个已经触发过的时间点，也有额外的重复执行保护。

### 7.5 上一次还没执行结束，下一次又到了怎么办？

源码：[packages/adapters/src/routines/routine-coalescing.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/routines/routine-coalescing.ts)

关键函数：

```typescript
findPendingRoutineTick()
```

Rakazo 会区分不同场景：

| 上一次周期 Run 的状态 | 本次定时触发的处理 |
|---|---|
| 已经完成 | 正常创建新 Run |
| 尚未执行、配置一致 | 可以复用待执行 Run |
| 已经开始执行且仍活跃 | 跳过本次重叠触发 |
| 长时间等待用户回答 | 符合条件时结束旧等待，启动本次任务 |
| 手动执行或事件触发 | 不纳入普通周期任务的合并逻辑 |

这叫 **Coalescing（任务合并）**。

它避免一个每分钟触发的 Routine，因为单次执行很慢，就无限积累待执行的任务。

---

## 八、后台 Run 如何进入 Pi Agent Loop？

源码阅读顺序：

| 文件 | 关键类或函数 |
|---|---|
| [run-routines.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runs/assembly/run-routines.ts) | `wakeRoutine()` |
| [wake-run.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runs/wakeups/wake-run.ts) | `wakeRun()` |
| [run-wakeup.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runs/wakeups/run-wakeup.ts) | `RunJobPublisher`、`RunStarter` |
| [executor.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runs/executor/executor.ts) | `continueRun()`、`execute()` |
| [run-attempt.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runs/lifecycle/run-attempt.ts) | `claimRunAttempt()`、`holdRun()` |
| [run-assembly.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runs/assembly/run-assembly.ts) | `assembleRunTurn()` |

### 8.1 实际调用链

```text
Graphile Worker
  └── routine.wakeup
       └── wakeRoutine()
            ├── 数据库事务：更新 Routine + 创建 Run
            ├── wakeRun()
            │    └── RunJobPublisher.enqueue()
            │         ├── 更新 runs.wakeAt
            │         └── RunStarter.start()
            │              └── run.continue handler
            │                   └── executor.continueRun()
            │                        ├── claimRunAttempt()
            │                        ├── holdRun()
            │                        ├── assembleRunTurn()
            │                        └── runModelTurn()
            │                             └── Pi Agent Loop
            └── 安排下一次 routine.wakeup
```

从 `executor.continueRun()` 开始，就进入我们第二课、第三课学习的执行体系。

**Rakazo 没有为了定时任务再开发一套独立的 Agent Engine。**

用户发送消息和 Routine 触发，最终使用同一套 Run Engine。

### 8.2 后台 Run 与聊天 Run 有何区别？

| 比较维度 | 用户聊天 | Routine |
|---|---|---|
| `trigger` | `user` | `routine` |
| Prompt 来源 | 用户消息 | Routine 保存的指令 |
| `routineId` | 通常为空 | 对应 Routine |
| 触发者 | 用户 | 调度系统 |
| 模型调用 | Run Engine | Run Engine |
| 沙箱使用 | 按需启动 | 按需启动 |
| 结果交付 | 聊天回复 | 主动消息及通知 |

### 8.3 后台任务是否会阻塞用户聊天？

这里有一个很有意思的设计：`Routine.inChat`。

源码：[packages/adapters/src/runs/assembly/run-assembly-records.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runs/assembly/run-assembly-records.ts#L200)

```mermaid
flowchart TD
    subgraph A["inChat = true：聊天中运行"]
        A1[用户聊天 Run] --> A2[Routine Run]
        A2 --> A3[后续聊天 Run]
    end
    subgraph B["inChat = false：独立后台运行（默认）"]
        B1[Chat Run]
        B2[Routine Run]
    end
```

| inChat = true | inChat = false（默认） |
|---|---|
| 等待聊天内其他工作 | 可与聊天并行 |
| 使用完整聊天历史范围 | 读取最近聊天及历史任务结果 |
| 适合依赖对话的任务 | 适合监控、日报等任务 |

默认的独立后台模式并不意味着可以无条件并行操作同一个 Computer。沙箱的执行租约仍然需要遵守第四课讲解的并发控制规则。

另外，后台任务在构造 Prompt 时还会加入专门的 Routine Instruction。

源码：[routine-run.prompt.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/routines/routine-run.prompt.ts)

其主要指令包括：

- 立即执行本次计划任务。
- 不要再创建一个重复的定时任务。
- 区分已经汇报过的结果和本次变化。
- 独立后台模式下，需要更多历史信息时主动查询。
- 只有用户才能解决的问题，才向用户请求帮助。

---

## 九、沙箱如何按需唤醒？

这是 Rakazo 非常值得借鉴的架构设计。

假设你有 10,000 个用户，每个用户设置了一个每天执行一次的 Routine。

是否需要让 10,000 个 Boat Sandbox 全天在线？

**不需要。**

### 9.1 Lazy Computer

实际源码：

- [packages/adapters/src/runs/assembly/run-assembly-capabilities.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runs/assembly/run-assembly-capabilities.ts#L265)
- [packages/adapters/src/runs/assembly/run-computer.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runs/assembly/run-computer.ts)

关键函数：

```typescript
lazyRunComputer()
prepareRunComputer()
```

`lazyRunComputer()` 的核心实现：

```typescript
export function lazyRunComputer(start: () => Promise<ComputerRef>) {
  let started: Promise<ComputerRef> | undefined;

  return {
    get(): Promise<ComputerRef> {
      started ??= start();
      return started;
    },
  };
}
```

以上是简化后的源码。实际实现还缓存启动失败，并记录已就绪的 Computer。

只有工具真正调用 `get()` 时，才执行 Computer 启动逻辑。

### 9.2 两种不同的 Routine

**任务 A：每天发一条文字提醒**

```mermaid
flowchart TD
    A[Routine] --> B[Agent]
    B --> C[LLM]
    C --> D[消息]
    S[Sandbox 保持休眠]
```

**任务 B：每天执行 Python 网站检测脚本**

```mermaid
flowchart TD
    A[Routine] --> B[Agent]
    B --> C[Tool Call]
    C --> D[唤醒 Sandbox · 执行]
    D --> E[Tool Result]
    E --> B
    B --> F[消息]
    D -.-> G[保存环境 · 再次休眠]
```

任务是否使用 Computer，决定沙箱是否启动。

### 9.3 沙箱启动的实际流程

当 Agent 调用了需要 Computer 的工具：

```text
Tool Handler
  └── lazyRunComputer.get()
       ├── waitForRunComputerLease()
       ├── provisionComputer()
       │    ├── 检查 Computer 当前状态
       │    ├── 创建或恢复 Provider Sandbox
       │    └── 必要时恢复持久化工作环境
       ├── scheduleComputerSleep()
       └── 返回 ComputerRef
```

这是第四课 Computer 状态机与第三课 Tool Calling 的结合点。

### 9.4 Routine 使用的沙箱多久后休眠？

源码：[packages/adapters/src/computers/computer-idle.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/computers/computer-idle.ts#L319)

```typescript
const DEFAULT_ROUTINE_SANDBOX_IDLE_MS = 60 * 1000;
```

默认是 **60 秒**。

相关环境变量：

```bash
ROUTINE_SANDBOX_IDLE_MS=60000
```

在非交互式 Run 新启动了 Computer 时，源码安排了较短的休眠期限：

```typescript
const sleepAt =
  !isConversationalRun(run.trigger) && computer.started
    ? routineSleepNotAfter()
    : undefined;

scheduleComputerSleep(
  deps.jobs,
  storedComputer.id,
  sleepAt
);
```

这不是说无论 Agent 有没有运行完，60 秒之后都强制关闭沙箱。

休眠任务还必须检查 Computer 是否正在使用、是否存在有效租约、是否需要保存文件等条件。

这实现了成本控制：后台任务没有人在聊天里等待下一条消息，因此通常不需要让沙箱保持较长时间的预热状态。

---

## 十、主动消息是如何发送的？

用户没有发送新的消息，但 Routine 执行完成后，仍然需要将结果告诉用户。

Rakazo 将 Agent 执行与消息交付分开处理。

### 10.1 第一层：持久化聊天结果

源码：

- [packages/adapters/src/runs/lifecycle/run-complete.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runs/lifecycle/run-complete.ts)
- [packages/db/src/threads/events.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/db/src/threads/events.ts#L784)

执行完成时调用：

```typescript
deps.events.finalizeRun()
```

在完成事务中处理 Run 状态、生成的消息、事件及相关的交付补偿工作。

数据库中可以出现：

```text
events:
  routine.fired
  run.started
  agent.tool.called
  ...
  thread.message.created
  run.completed
```

如果有最终的可见回复，用户再次打开 App 就可以看到它，即使用户执行任务期间完全不在线。

### 10.2 第二层：主动推送通知

源码：[packages/adapters/src/runs/lifecycle/run-notifications.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runs/lifecycle/run-notifications.ts)

关键函数：

```typescript
notifyRun()
deliverChatNotice()
```

负责处理：

- 是否需要标记未读。
- 在线客户端的事件通知。
- 手机 Push Notification。
- 用户的通知及静音偏好。

### 10.3 第三层：Telegram 等外部消息应用

源码：

- [packages/adapters/src/messaging/messaging-delivery.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/messaging/messaging-delivery.ts#L81)
- [packages/adapters/src/messaging/messaging-outbound-queue.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/messaging/messaging-outbound-queue.ts)

核心类：

```typescript
class MessagingDelivery extends MessagingOutboundQueue
```

核心函数：

```typescript
deliverRun(runId)
```

Routine 的外部消息交付会检查 Run 是否已经完成、是否存在记录好的回复和关联的消息身份，以及外部账号是否仍然正确关联。

发送记录持久化到 `messaging_outbound` 中。

如果即时交付发生失败，还有 `messaging.reply`、`messaging.send` 等后台 Job 作为补偿机制。

好处是：**Telegram 发送失败，不需要把已经完成的 Agent 任务重新执行一遍。**

### 10.4 静默执行

考虑下面的任务：

> 每隔 1 小时检查一次网站，如果没有变化，不要打扰我。

即使 Routine Run 成功完成，也不一定需要产生一条可见的 Bot 回复或推送。

需要注意，实际上有两种节省成本的方式：

- 普通定时 Routine：调用模型后，由 Agent 决定是否静默。
- 变化检测 Watch：先检测变化，没有变化时甚至不创建 Agent Run。

第二种明显更适合持续监控的网站或数据源。

---

## 十一、Routine Watch：先检查变化，再决定是否调用模型

源码：[packages/adapters/src/routines/routine-watch.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/routines/routine-watch.ts#L549)

关键函数：

```typescript
tickRoutineWatch()
```

在 `wakeRoutine()` 中，普通 Cron 创建 Run 之前，还有一条 Watch 分支。

```mermaid
flowchart TD
    A[Routine 到期] --> B{是否配置 Watch}
    B -->|否| F[创建 Agent Run]
    B -->|是| C[读取监控目标]
    C --> D[比较 watchState]
    D --> E{出现符合条件的变化}
    E -->|是| F
    E -->|否| G[只更新 watchState]
    F --> H[调用模型]
    H --> I[发布结果]
    G --> J[安排下次检查]
    I --> J
```

例如监控一个 MCP 工具返回的待办列表：

第一次读取：

```json
["Task A", "Task B"]
```

将其作为基准状态保存。

第二次读取：

```json
["Task A", "Task B"]
```

没有变化，不创建 Agent Run。

第三次读取：

```json
["Task A", "Task B", "Task C"]
```

发现符合条件的新增任务，再创建 Agent Run 进行分析。

源码会将变化说明追加到此次 Routine 的 Prompt 中。

这是一种典型的 **Event-Driven Agent + Polling Watch** 设计。它不需要持续调用大模型，但监控本身如果涉及命令、文件等 Computer 能力，仍然可能需要唤醒沙箱。

---

## 十二、失败重试：Rakazo 的多层可靠性设计

这里一定不要把所有重试混为一谈。

Rakazo 至少有以下几个不同层面的恢复机制。

| 层级 | 处理的问题 |
|---|---|
| Graphile Job 重试 | 后台 Job 执行失败 |
| Run Attempt 恢复 | 执行进程崩溃、租约失效及特定暂时性错误 |
| Routine Run 重试 | 符合条件的模型临时失败 |
| Routine 退避及暂停 | 持续不可恢复的账户或资源问题 |
| Reconciler | 发现遗漏的唤醒、任务或待恢复状态 |

### 12.1 Graphile Worker Job 重试

相关源码：[wakeup.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runs/wakeups/wakeup.ts)

Graphile Worker 记录任务的：

- `attempts`
- `max_attempts`
- `run_at`
- `locked_at`
- `last_error`

假设 `routine.wakeup` 在数据库事务执行前遇到了暂时性的数据库故障，Job 抛出错误，队列可以延迟再次处理。

但如果已经成功创建了 Run，再次收到同一个 Job，前面讲过的时间校验和 nonce 会防止重复创建。

### 12.2 模型调用失败后的 Routine 重试

源码：

[packages/adapters/src/runs/assembly/run-routines.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runs/assembly/run-routines.ts)

关键函数：

```typescript
scheduleRoutineRetry()
retryRoutineRun()
```

实际配置：

```typescript
const ROUTINE_RETRY_DELAY_MS = 12 * 60_000;

const ROUTINE_RETRY_NEXT_RUN_WINDOW_MS = 30 * 60_000;
```

满足条件时，至少延迟 12 分钟再次尝试；另外还会考虑模型供应商限流的恢复时间。

但不是任何失败都允许自动重试。

源码要求：

```text
trigger == routine
routineId 存在
不是已经重试过的 Run
错误属于 TransientModelError
没有已经记录的工具调用
没有已经产生的 Bot 消息
下一次正常运行不临近重试时间
```

如果满足条件，发布：

```typescript
routineRetryJob(failedRunId, retryAt)
```

这个 Job 的名称就是：

```text
routine.retry
```

### 12.3 为什么执行过 Tool 就不轻易重试？

举例：

1. Routine 需要发送一封邮件。
2. Agent 已经调用邮件工具，邮件发送成功。
3. 后续模型调用崩溃。
4. 如果直接重新运行整个 Routine，可能再次发送邮件。

因此，Rakazo 会检查 `agent.tool.called` 事件和 Bot 消息，以保守的方式阻止可能重复产生副作用的整次重新执行。

这也说明 Rakazo 的幂等设计并不是声称所有外部操作都可以做到绝对 Exactly Once。

### 12.4 重试创建的是新 Run

`retryRoutineRun()` 并不是简单地把之前的 Run 从 `failed` 改回 `queued`。

它创建一个新的 Run，并记录：

```typescript
retryOfRunId: failed.id
```

数据库还有唯一约束：

```prisma
retryOfRunId String? @unique
```

所以一条原始失败 Run 最多只能产生一条由其直接关联的 Routine 重试 Run。

```mermaid
flowchart TD
    A["Run A：failed<br/>模型临时错误、无工具副作用、无 Bot 消息"]
    A -->|"延迟至少 12 分钟"| J[routine.retry]
    J --> B["Run B：queued → completed<br/>retryOfRunId = Run A.id"]
```

### 12.5 模型账户故障时的指数退避

源码：[packages/adapters/src/routines/routine-backoff.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/routines/routine-backoff.ts)

关键函数：

```typescript
backOffRoutineAfterAccountError()
clearRoutineBackoff()
releaseRoutineBackoffs()
```

基础等待时间为 5 分钟，最大 24 小时。

| 连续失败次数 | 基础退避时间 | 相对长度示意 |
|---|---:|---|
| 第 1 次 | 5 分钟 | █ |
| 第 2 次 | 10 分钟 | ██ |
| 第 3 次 | 20 分钟 | ████ |
| 第 4 次 | 40 分钟 | ████████ |
| 第 5 次 | 80 分钟 | ████████████████ |
| 第 6 次 | 160 分钟 | ████████████████████████████████ |

上表表示未受其他限制时的基础指数退避值。实际下一次运行时间还会根据 Cron 节奏、模型供应商恢复时间以及 Routine 是否已经暂停等条件调整。

它通过修改数据库中的 `accountFailures` 和 `nextRunAt` 来降低持续失败产生的无效调用。

### 12.6 连续失败自动暂停

源码：[packages/adapters/src/routines/routine-failure-pause.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/routines/routine-failure-pause.ts)

实际常量：

```typescript
ROUTINE_FAILURE_PAUSE_AFTER = 5
```

针对符合条件、需要用户处理的重复同类故障，连续失败五次后可以自动暂停 Routine。

如果是明确需要重新登录的故障，内部阈值甚至可以降为一次。

暂停时：

```typescript
{
  active: false,
  nextRunAt: null,
  failurePausedAt: now,
  failurePaused: true
}
```

普通的服务端错误并不直接按照这个用户故障策略处理。

---

## 十三、Reconciler：整个后台系统的最后一道保障

假设进程执行到下面这个位置突然崩溃：

```text
Routine 已更新
Run 已经写入数据库
进程崩溃
wakeRun() 尚未执行
```

怎么办？

Rakazo 使用 Reconciler（状态对账与修复器），以及专门的 Run 恢复扫描。

源码：

[packages/adapters/src/runs/wakeups/job-reconciler.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runs/wakeups/job-reconciler.ts)

### 13.1 Reconciler 定期扫描

该版本的默认参数：

```typescript
DEFAULT_INTERVAL_MS = 30_000;
DEFAULT_BATCH_SIZE = 100;
ROUTINE_LOOKAHEAD_MS = 60_000;
```

默认每 30 秒检查相关状态，Routine 扫描会寻找已经到期或者未来 60 秒内到期的有效记录。

发现问题时：

```typescript
enqueueCurrentRoutineWake()
```

源码：[routine-wakeup.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runs/wakeups/routine-wakeup.ts)

这个函数会通过数据库行锁再次确认 Routine 未发生变化，再发布唤醒任务。

它使用 `keepExisting: true`，避免修复逻辑不停覆盖一个正在正常重试、尚未度过退避期限的 Job。

### 13.2 Run 恢复扫描

`RunWorkerHost` 有独立的恢复扫描，默认间隔 5 秒，检查诸如：

- 已到期但尚未启动的 `queued` Run。
- 租约已经过期的 `leased`、`running` Run。
- 已经达到恢复时间的部分等待状态 Run。

它还订阅：

```text
runs:ready
```

用于接收其他进程移交的 Run。

### 13.3 多实例如何避免重复扫描？

Reconciler 使用 PostgreSQL Advisory Lock 进行领导者选举。

源码函数：

```typescript
createPostgresReconciliationLeadership()
```

```mermaid
flowchart TD
    A["Worker 1<br/>Leader"] --> L[PostgreSQL Advisory Lock]
    B["Worker 2<br/>Follower"] -.-> L
    C["Worker 3<br/>Follower"] -.-> L
    L --> R[执行 Reconciler]
```

连接失效后，其他实例可竞争领导权。

这种机制对于你使用 k3s 部署多个 Worker 实例非常有参考价值。

不需要额外部署一个专门的 Leader Election 服务。

---

## 十四、完整端到端时序图

把前面所有的知识串起来。

```mermaid
sequenceDiagram
    participant U as User
    participant A as API
    participant DB as PostgreSQL
    participant G as Graphile Worker
    participant R as Run Engine
    participant L as LLM
    participant S as Sandbox
    participant N as Messaging

    U->>A: 创建Routine
    A->>DB: 保存Routine与nextRunAt
    A->>G: 安排routine.wakeup
    Note over U,S: 用户可以离线，沙箱可以休眠

    G->>DB: 到期领取Job
    G->>DB: 校验并认领Occurrence
    G->>DB: 事务更新nextRunAt并创建Run
    G->>R: wakeRun / RunStarter
    G->>G: 安排下一次Routine唤醒

    R->>DB: 认领Run，建立Attempt和Lease
    R->>L: 发送Prompt与上下文

    alt 需要使用Computer工具
        L-->>R: Tool Call
        R->>DB: 获取Computer租约
        R->>S: 创建或恢复Sandbox
        R->>S: 执行命令
        S-->>R: Tool Result
        R->>L: 返回工具结果
    else 不需要Computer
        Note over R,S: 沙箱不必启动
    end

    L-->>R: 最终结果或静默结束
    R->>DB: finalizeRun
    R->>N: 主动交付可见结果
    N-->>U: App消息或外部应用消息
    opt 本次使用了Sandbox
        R->>G: Computer休眠相关Job
        G->>S: 满足空闲条件后休眠
    end
```

---

## 十五、完整数据库状态变化

假设某任务每天上午 09:00 执行，本次正常完成且使用了 Computer。

以下时间采用用户任务的本地时间，仅为教学示例。

| 时间 | Routine | Run | Computer |
|---|---|---|---|
| 08:50 | active，nextRunAt=09:00 | 尚未创建 | 已停止 |
| 09:00 | 更新 lastRunAt，nextRunAt 推进到次日 | queued | 已停止 |
| 09:00:01 | 保持下一次时间 | running | 已停止 |
| 09:00:05 | 不变 | running | 需要工具，开始启动 |
| 09:00:10 | 不变 | running | running |
| 09:00:30 | 不变 | completed | 运行完成、等待空闲休眠 |
| 满足休眠条件后 | 不变 | completed | 保存环境后停止 |
| 次日 09:00 | 再次推进时间 | 创建新的 Run | 按需启动 |

其中一个 Routine 对应多个 Run，一个 Run 又可能对应多个 Attempt。

```mermaid
flowchart TD
    R["Routine<br/>长期任务定义"]
    R --> A["Run 1<br/>一次业务执行"]
    R --> B["Run 2<br/>一次业务执行"]
    R --> C["Run 3<br/>一次业务执行"]
    B --> T1["Attempt 1<br/>failed"]
    B --> T2["Attempt 2<br/>completed"]
```

Routine、Run、Attempt 是三个不同生命周期层级。

---

## 十六、动手实验

建议在本地测试环境完成以下实验，不要直接操作生产环境的 Graphile Worker 内部表。

### 实验一：运行 Rakazo 自带的调度测试

切换到固定版本：

```bash
git clone https://github.com/elie222/rakazo.git

cd rakazo

git checkout 74b5350a
```

按照项目 README 安装依赖和生成 Prisma Client。

然后在仓库根目录执行：

```bash
pnpm exec vitest run \
  packages/core/src/routines/schedule.test.ts
```

接着执行：

```bash
pnpm exec vitest run \
  packages/adapters/src/routines/routine-scheduling.test.ts
```

第二个测试文件尤其值得阅读，实际包含如下测试场景：

- 不提前执行未来的 Routine。
- 上一次周期任务仍活跃时跳过新触发。
- 已经存在待执行 Run 时进行合并。
- Job 发布失败后保留持久化状态。
- 不重复执行已经触发过的时间点。

还有以下测试可以作为进阶练习：

```bash
pnpm exec vitest run \
  packages/adapters/src/routines/routine-lateness.test.ts \
  packages/adapters/src/routines/routine-backoff.test.ts \
  packages/adapters/src/runs/wakeups/job-reconciler.test.ts \
  packages/adapters/src/runs/wakeups/run-wakeup.test.ts
```

带有 `.postgres.test.ts` 的测试则根据仓库测试环境配置准备 PostgreSQL 后再运行。

### 实验二：观察真实 Routine 数据库状态

在 Rakazo 中创建一个测试 Routine：

> 每隔一分钟生成一条简短的当前时间提醒，不使用任何工具。

通过你平时使用的 Beekeeper Studio 或 `psql` 查询：

```sql
SELECT
    id,
    name,
    crons,
    timezone,
    active,
    "lastRunAt",
    "nextRunAt",
    "accountFailures"
FROM routines
ORDER BY "createdAt" DESC;
```

观察 `nextRunAt` 如何不断推进。

再查看 Run：

```sql
SELECT
    id,
    status,
    trigger,
    "routineId",
    "clientNonce",
    "wakeAt",
    "leaseOwner",
    "leaseFence",
    "startedAt",
    "completedAt",
    "retryOfRunId"
FROM runs
WHERE trigger = 'routine'
ORDER BY "createdAt" DESC
LIMIT 20;
```

重点验证：

- 多个 Run 是否关联同一个 `routineId`。
- `clientNonce` 是否对应不同的计划时间。
- 一个完整 Run 的生命周期如何变化。

### 实验三：直接观察 Graphile Worker 队列

此版本的 Graphile Worker 内部表可以使用以下只读 SQL 进行检查：

```sql
SELECT
    j.id,
    t.identifier,
    j.key,
    j.run_at,
    j.attempts,
    j.max_attempts,
    j.locked_at,
    j.last_error
FROM graphile_worker._private_jobs j
JOIN graphile_worker._private_tasks t
    ON t.id = j.task_id
WHERE t.identifier IN (
    'routine.wakeup',
    'routine.retry',
    'computer.sleep',
    'messaging.reply'
)
ORDER BY j.run_at;
```

执行前确保你的测试数据库账号有权读取 Graphile Worker 内部表。

观察每次 Routine 成功触发后，未来 Job 的时间如何更新。已经成功处理的 Job 可能从队列中移除，所以这不是完整的任务历史表。

### 实验四：验证沙箱延迟启动

创建两个 Routine。

| 任务 | Prompt |
|---|---|
| A | 每分钟生成一句时间提醒，不调用任何工具 |
| B | 每分钟调用终端执行 `date` 命令并汇报结果 |

分别执行，观察 Computer：

```sql
SELECT
    id,
    state,
    kind,
    "providerRef"
FROM computers;
```

预期：

- A 可以在不启动沙箱的情况下完成。
- B 在 Computer 工具执行时才需要获取并启动沙箱。
- B 结束后，满足空闲和持久化条件的 Computer 可以再次进入停止或休眠流程。

### 实验五：模拟 Worker 故障

在测试环境中：

1. 创建每分钟执行一次的 Routine。
2. 停止负责处理 Routine 调度的 Worker，确认没有其他副本继续处理这些 Job。
3. 等待三个执行周期。
4. 重新启动 Worker。
5. 观察 Reconciler 和 `RunWorkerHost` 的恢复情况。

重点验证三个问题：

- Routine 是否恢复执行？
- 是否产生不必要的多个历史补跑 Run？
- 原本已经在数据库中的 Run 是否能继续被发现和处理？

这是理解 Rakazo 可靠性机制最直观的实验。

实验完成后，建议禁用测试 Routine，以免继续产生模型调用和沙箱成本。

---

## 十七、如果我们使用 Python 重新实现类似的后台架构

结合你偏好的 Python + FastAPI，以及 k3s 部署方式，可以参考下面的组件映射。

| Rakazo | Python 技术方案 |
|---|---|
| Routine API | FastAPI |
| Prisma | SQLAlchemy |
| PostgreSQL | PostgreSQL |
| Croner | croniter + zoneinfo |
| Graphile Worker | PostgreSQL 持久化队列，例如 Procrastinate |
| RunStarter | 独立 asyncio 执行调度层 |
| Pi Agent | Pydantic AI 或自建 Agent Loop |
| Reconciler | asyncio 周期扫描 + PostgreSQL Advisory Lock |
| Sandbox Provider | Boat 或其他提供商的 Adapter |
| 消息交付 | Transactional Outbox + Notification Worker |

这些是可参考的技术映射，并非各组件完全等价。

特别是普通的 APScheduler 定时触发能力，不能直接代替 Rakazo 的整套持久化任务、事务认领、Run Lease、幂等、任务合并及恢复机制。

你真正值得借鉴的是它的**控制面架构**。

```mermaid
flowchart TD
    U[Web / Mobile App] --> A[FastAPI · API Service]
    A --> P
    subgraph P["PostgreSQL"]
        R[Routines]
        E[Runs]
        J[Jobs]
        M[Messages]
        L[Leases]
        O[Outbox]
    end
    P --> S[Scheduler]
    P --> W[Run Worker]
    P --> C[Reconciler]
    W --> API[Model API]
    W --> B[Boat Sandbox]
```

对比为每个用户部署一个长期运行的 Hermes 实例，这类集中式控制面可以让 Agent 调度和模型执行共享服务资源，只在任务需要时分配计算环境。

---

## 十八、本课测试

下面保留原课的五道测试题。建议先独立作答，再查看本节末尾的答案。

### 1. Routine 的 Cron 表达式在 Rakazo 中主要用于什么？

- A. 在每个沙箱中启动 crontab
- B. 计算下一次具体执行时间
- C. 控制模型的 Token 消耗

### 2. 两个 Worker 同时处理同一个定时触发，主要如何防止重复创建 Run？

- A. 数据库条件更新、事务及 nonce
- B. 依赖只有一个 Worker 实例
- C. 为每个用户启动独立容器

### 3. Routine 创建 Run 后，固定版本的常规执行路径是什么？

- A. 必须通过 Graphile 等待空闲槽位
- B. 通过 RunJobPublisher 和 RunStarter 启动
- C. 在 Boat 内运行 Agent 主进程

### 4. 只调用 LLM、不使用 Computer 工具的 Routine，需要启动沙箱吗？

- A. 每次都需要
- B. 不需要
- C. 只在用户离线时需要

### 5. 一次任务已经发送了邮件，随后模型发生临时故障，是否应该无条件重新运行整个任务？

- A. 应该，直到成功
- B. 应该立即重试五次
- C. 不应该，可能重复产生副作用

### 参考答案与解析

每题 20 分，共 100 分。

| 题号 | 答案 | 解析 |
|---|---|---|
| 1 | B | Cron 负责计算时间，持久化 Job 负责调度。 |
| 2 | A | 通过 Routine 状态校验、事务认领和唯一约束实现去重。 |
| 3 | B | run.continue 被 RunJobPublisher 特殊处理，由 RunStarter 直接启动。 |
| 4 | B | lazyRunComputer 的设计使沙箱能够延迟到真正需要时才启动。 |
| 5 | C | Routine 整体重试会检查工具调用和已产生的消息，减少重复副作用。 |

---

## 十九、本课总结

Rakazo 的 Routine 系统可以总结为七个核心设计：

1. **Routine 持久化**：将长期任务与具体的一次执行分离。
2. **Cron 时间计算**：计算下一次触发时间，而不是在用户沙箱里运行定时器。
3. **Graphile Worker 调度**：提供持久化后台 Job 队列。
4. **Run Engine 复用**：聊天和定时任务共享一套 Agent 执行架构。
5. **Lazy Sandbox**：用到命令或文件能力时才启动计算环境。
6. **异步消息交付**：执行任务与向用户发送结果解耦。
7. **故障恢复**：使用事务、幂等键、租约、重试、退避和 Reconciler 实现可靠性。

本课依据固定 commit 的实际源码进行静态分析；时序图、简化代码和数据库示例省略了部分权限、异常及配置分支。课程中的测试未实际执行，实验结果需要在你的本地环境中验证。

---

## 下一课预告

**第七课：Rakazo 的事件驱动架构、实时消息同步与前后端通信机制。**

建议重点学习：

- Event Store 的数据库设计。
- Thread 内部的事件序列号。
- Agent 流式输出如何传递给 Web 和 App。
- Realtime Fanout 跨进程通信。
- 用户离线及重新连接后的消息同步。
- 前端如何管理 Run、Message 和工具调用状态。
- 多 Worker 实例下如何保证客户端状态一致。

这样我们就能把服务端 Agent 执行、后台调度、持久化状态和客户端实时交互完整串联起来。
