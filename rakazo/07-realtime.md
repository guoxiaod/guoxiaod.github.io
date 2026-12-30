---
title: "第 7 课：事件驱动架构与实时消息同步"
layout: default
permalink: /rakazo/07-realtime.html
---

# 第 7 课：事件驱动架构与实时消息同步

[上一篇：第 6 课](/rakazo/06-routine.html) | [课程目录](/rakazo/) | [下一篇：第 8 课](/rakazo/08-tools-mcp-skills.html)

> 源码版本：[`74b5350a`](https://github.com/elie222/rakazo/tree/74b5350a1f6db16e5d8b495fa7d510e21c377929)。建议学习：90 分钟。流程图和代码摘录省略部分异常/权限分支；实验用于独立测试环境。

**学习目标**：理解 Worker 执行任务时客户端如何接收进度、工具调用和消息；断线后如何恢复，不依赖任务一直绑定客户端连接。

## 1. 数据、信号与客户端投影

Message 是具体聊天记录，Event 是状态变化，Run 是执行状态，Thread Snapshot 是客户端当前视图。Rakazo 并非所有业务都采用纯 Event Sourcing，而是维护业务表并通过事件传递变化。

| 文件 | 关键函数 |
|---|---|
| [`packages/db/src/threads/events.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/db/src/threads/events.ts) | appendEvent、appendEventInTransaction、finalizeRun |
| [`packages/db/src/threads/event-stream.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/db/src/threads/event-stream.ts) | eventsAfter、followThreadEvents、notifyRealtime、ChangeLatch |
| [`packages/adapters/src/notifications/realtime.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/notifications/realtime.ts) | PostgresRealtimeFanout |
| [`apps/api/src/routes/threads.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/apps/api/src/routes/threads.ts) | threads.subscribe |
| [`apps/web/src/pages/shell/chat/use-thread-sync.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/apps/web/src/pages/shell/chat/use-thread-sync.ts) | Web 同步 |
| [`apps/mobile/lib/thread/thread-sync.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/apps/mobile/lib/thread/thread-sync.ts) | Mobile 同步 |
| [`packages/core/src/threads/thread-subscription.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/core/src/threads/thread-subscription.ts) | runThreadSubscription |
| [`packages/core/src/threads/thread-snapshot-events.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/core/src/threads/thread-snapshot-events.ts) | reduceThreadSnapshot |
| [`packages/adapters/src/runs/lifecycle/run-progress.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/lifecycle/run-progress.ts) | flushProgress、publishInterimMessage |

## 2. 事件顺序

Thread 保存 nextEventSeq 和 nextMessageSeq，各自用于事件与消息排序。events 有 threadId + seq 唯一约束。appendEventInTransaction 在事务中递增序号并写入事件。不同 Thread 的事件序号不是一个全局顺序。

典型事件：routine.fired、run.started、agent.tool.called、thread.progress、thread.message.created、run.completed。不同任务产生的活动不同，不一定每种都出现。

eventsAfter(threadId, cursor) 按 seq > cursor 升序读取。notifyRealtime 则发布 thread:<id> 的轻量信号，payload 包含 cursor，不需要将完整聊天内容放入 PostgreSQL NOTIFY。

PostgresRealtimeFanout.publish 使用 SELECT pg_notify(...)，其他进程通过 LISTEN 接收。通知不是持久化队列：它丢失时，后续查询仍可从数据库发现事件。

## 3. 事件流与断线恢复

followThreadEvents 先订阅通知，再循环批量读取持久事件、yield ProductEvent、等待 latch 变化或补偿检查。该版本每批 200 条，启用 realtime 后默认补偿间隔 30 秒，纯轮询模式 400ms。客户端 runThreadSubscription 的 idle timeout 是 45 秒，并处理断线、重试及 snapshot 恢复。

```mermaid
sequenceDiagram
    participant W as Worker
    participant D as PostgreSQL
    participant A as API
    participant C as Client
    C->>A: get snapshot
    A-->>C: snapshot + cursor=100
    C->>A: subscribe(cursor)
    W->>D: append Event 101
    W->>D: pg_notify cursor 101
    D-->>A: wake signal
    A->>D: query events after 100
    A-->>C: Event 101
    C--xA: disconnect
    W->>D: append 102 and 103
    C->>A: subscribe(cursor=101)
    A->>D: query events after 101
    A-->>C: replay 102,103
```

API 还会过滤客户端不能查看的事件；序号因此允许有不可见事件留下的缺口，不代表一定丢失。Reducer 更新客户端本地投影；不能直接归约的事件触发 snapshot 刷新。客户端端点的实际传输由 oRPC event iterator 等机制维护，而非要求每个模型 token 都持久化为消息。

## 4. 数据观察与实验

```sql
SELECT seq, type, "runId", "createdAt"
FROM events WHERE "threadId"='YOUR_THREAD_ID'
ORDER BY seq DESC LIMIT 100;
```

测试 Agent 执行较长的任务，在浏览器断网后让任务完成，恢复连接；验证最终状态可恢复。使用两个客户端打开同一个可访问 Thread，观察跨进程变化。不要要求原始消息和 Query Cache 必须完全无网络重读，那不是设计目标。

```bash
pnpm exec vitest run \
  packages/db/src/threads/event-stream.test.ts \
  packages/core/src/threads/thread-subscription.test.ts \
  packages/core/src/threads/thread-snapshot-events.test.ts
```

结论：实时性依赖通知，可靠性依赖持久化记录、游标和事件重放。

---

[上一篇：第 6 课](/rakazo/06-routine.html) | [课程目录](/rakazo/) | [下一篇：第 8 课](/rakazo/08-tools-mcp-skills.html)
