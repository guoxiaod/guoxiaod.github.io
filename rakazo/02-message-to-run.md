---
title: "第 2 课：用户消息到 Run Engine 的完整流程"
layout: default
permalink: /rakazo/02-message-to-run.html
---

# 第 2 课：用户消息到 Run Engine 的完整流程

[上一篇：第 1 课](/rakazo/01-architecture.html) | [课程目录](/rakazo/) | [下一篇：第 3 课](/rakazo/03-pi-agent.html)

> 源码版本：[`74b5350a`](https://github.com/elie222/rakazo/tree/74b5350a1f6db16e5d8b495fa7d510e21c377929)。建议学习：90–120 分钟。流程图和代码摘录省略部分异常/权限分支；实验用于独立测试环境。

**学习目标**：追踪一条用户消息从客户端到数据库，再到模型执行与消息交付；掌握 Run、Attempt、Lease 与恢复机制。

## 1. 从真实入口开始

| 文件 | 关键函数 / 类 |
|---|---|
| [`apps/api/src/routes/threads.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/apps/api/src/routes/threads.ts) | `threadsRoutes`、发送消息 Handler |
| [`apps/api/src/threads/thread-send.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/apps/api/src/threads/thread-send.ts) | 发送消息相关支持逻辑 |
| [`packages/db/src/threads/events.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/db/src/threads/events.ts) | `sendUserMessage`、`appendEventInTransaction`、`finalizeRun` |
| [`packages/adapters/src/runs/wakeups/wake-run.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/wakeups/wake-run.ts) | `wakeRun` |
| [`packages/adapters/src/runs/wakeups/run-wakeup.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/wakeups/run-wakeup.ts) | `RunJobPublisher`、`RunStarter`、`RunWorkerHost` |
| [`packages/adapters/src/runs/executor/executor.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/executor/executor.ts) | `continueRun`、内部 `execute` |
| [`packages/adapters/src/runs/lifecycle/run-attempt.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/lifecycle/run-attempt.ts) | `claimRunAttempt`、`holdRun` |
| [`packages/adapters/src/runs/assembly/run-assembly.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/assembly/run-assembly.ts) | `assembleRunTurn` |
| [`packages/adapters/src/runs/turn/run-model-turn.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/turn/run-model-turn.ts) | `runModelTurn` |

客户端通过 oRPC 提交消息；API 检查认证、Space 和 Thread 的权限，再检查任务和模型相关条件。发送时使用 client nonce，帮助识别因网络重试导致的重复提交。

`sendUserMessage()` 在事务中保存用户消息、创建或关联 Run、写入事件。具体分支取决于聊天是否已经忙碌、是否存在等待输入或 steering。对于一个空闲聊天的普通新消息，返回新创建的 queued Run ID，然后调用 `wakeRun()`。

## 2. 为什么 Run 不必在 Graphile Worker 等待长队列？

该 commit 的 `RunJobPublisher.enqueue()` 特殊处理 `run.continue`：给 queued Run 写入 wakeAt，再调用 `RunStarter.start()`，其他普通 Job 委托给后台队列。进程无法接手时，可以发布 `runs:ready` 进行移交。RunWorkerHost 负责扫描已到期的 queued Run、租约过期的运行中 Run 和部分待恢复状态。

因此，持久化 Run 是真相，唤醒只是促使它尽快执行的信号。Graphile 还有兼容和补偿任务，不代表所有新聊天都要等待 Graphile 领取。

## 3. 数据库对象与典型状态

| 对象 | 关键字段 |
|---|---|
| messages | threadId、runId、role、seq、clientNonce |
| runs | status、trigger、prompt、userId、spaceId、threadId、wakeAt、leaseOwner、leaseFence、leaseExpiresAt |
| attempts | runId、fence、status、startedAt、finishedAt、error |
| events | threadId、seq、type、runId、payload |

典型空闲聊天：

1. 用户消息保存，Run.status=queued，trigger=user。
2. RunStarter 尝试执行，claimRunAttempt 取得数据库所有权，创建 Attempt；具体路径可经过 leased 后进入 running。
3. holdRun 管理租约、heartbeat 和相关资源。
4. assembleRunTurn 加载上下文、模型、工具、必要的能力。
5. runModelTurn 调用 Agent Runtime，写入实际活动。
6. finalizeRun 在事务里结算 Run、Attempt、最终消息与事件，之后交付通知；Run 成功时为 completed，失败或等待时进入相应状态。

LeaseOwner 表示当前执行进程，LeaseFence 防止旧执行者在失去租约后继续提交结果。不能假定每次重试都是创建新 Run；同一个 Run 可能有多个 Attempt。

```mermaid
sequenceDiagram
    participant C as Client
    participant A as API
    participant D as PostgreSQL
    participant S as RunStarter
    participant R as Run Engine
    participant L as LLM
    C->>A: send message + clientNonce
    A->>D: transaction: Message + Run + Event
    D-->>A: Run ID queued
    A->>S: wakeRun
    S->>R: continueRun
    R->>D: claim Run + create Attempt/Lease
    R->>R: assembleRunTurn
    R->>L: Agent turn
    L-->>R: Result
    R->>D: finalizeRun transaction
    D-->>A: Event signal
    A-->>C: Realtime results
```

若应用在 DB 提交与唤醒之间崩溃，恢复扫描会发现持久化 Run；若在运行中崩溃，则等待租约失效并走恢复路径，而不是盲目重建消息。

## 4. 实验：追踪实际 Run

在测试 Bot 发一条简单消息，使用开发环境中的 Beekeeper Studio 或 psql 执行只读 SQL：

```sql
SELECT id, "threadId", trigger, status, "wakeAt",
       "leaseOwner", "leaseFence", "leaseExpiresAt",
       "startedAt", "completedAt"
FROM runs
ORDER BY "createdAt" DESC LIMIT 10;

SELECT "runId", fence, status, "startedAt", "finishedAt"
FROM attempts
WHERE "runId" = 'YOUR_RUN_ID'
ORDER BY "startedAt";
```

观察重复发送和断线时是否出现重复 Run，以及恢复时同一个 Run 对应的 Attempt 是否发生变化。

```bash
pnpm exec vitest run packages/adapters/src/runs/wakeups/run-wakeup.test.ts
```

下一课从 assembleRunTurn 之后追踪到 Pi Agent Loop。

---

[上一篇：第 1 课](/rakazo/01-architecture.html) | [课程目录](/rakazo/) | [下一篇：第 3 课](/rakazo/03-pi-agent.html)
