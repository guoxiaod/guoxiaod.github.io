---
title: "第 7 课：事件驱动架构与实时消息同步"
layout: default
permalink: /rakazo/07-realtime.html
---

# **第七课：事件驱动架构与实时消息同步**

[上一篇：第 6 课](/rakazo/06-routine.html) | [课程目录](/rakazo/) | [下一篇：第 8 课](/rakazo/08-tools-mcp-skills.html)

> 源码版本：[`74b5350a`](https://github.com/elie222/rakazo/tree/74b5350a1f6db16e5d8b495fa7d510e21c377929)。建议学习：90 分钟。流程图和代码摘录省略部分异常/权限分支；实验用于独立测试环境。

<details markdown="1">
<summary>课程导言与进度</summary>

可以。按照我们前六课的学习深度，我建议把整个 **Rakazo 源码学习课程定为 11 课，还剩 5 课**。

我这次将第七至第十一课一起生成，不再需要你逐课发送指令。继续使用之前固定的 [Rakazo commit 74b5350a](https://github.com/elie222/rakazo/tree/74b5350a1f6db16e5d8b495fa7d510e21c377929?utm_source=chatgpt.com)。

**课程进度：已学习 6 / 11 课**

1. 项目整体架构
2. 用户消息与 Run Engine
3. Pi Agent Loop 与 Tool Calling
4. Sandbox 生命周期与文件持久化
5. 上下文工程、记忆与压缩
6. Routine 定时任务与后台调度
7. 事件驱动与实时消息同步
8. MCP、Skills、工具扩展与审批
9. 多租户、权限与数据隔离
10. Monorepo、oRPC 与业务模块设计
11. 生产部署、可观测性与综合实践

剩余课程预计需要 8—10 小时深入学习。特别是第九、十、十一课，对于你自己使用 FastAPI、TypeScript、PostgreSQL 和 k3s 开发多租户 Agent 平台，会有很大的参考价值。

</details>

本课的核心问题是：

> Agent 在 Worker 中执行时，用户的手机和网页如何实时看到模型文字、工具调用、执行结果以及任务状态？断线之后又如何恢复？

## **7.1 首先理解整体通信架构**

Rakazo 并没有要求每个 Agent Run 都绑定一个长期存在的客户端 HTTP 请求。

它使用持久化事件、PostgreSQL 通知以及客户端事件流实现解耦。

```mermaid
flowchart LR
    L["Pi Agent Loop"] --> P["Run Progress"]
    P --> D[("PostgreSQL Events")]
    D --> F["Realtime Fanout"]
    F --> A["API Event Stream"]
    D --> A
    A --> W["Web Client"]
    A --> M["Mobile Client"]
    W --> R["Thread Snapshot Reducer"]
    M --> R
    R --> U["更新聊天界面"]
```

关键思想：

- PostgreSQL 保存真实业务状态。
- Realtime Fanout 负责通知其他进程有变化。
- API 读取事件并推送给客户端。
- 前端根据事件更新本地状态。
- 客户端断线不会导致后台 Run 天然停止。

## **7.2 关键源码阅读地图**

以下链接全部固定到本课程使用的 commit。

| 源码文件                                                                                                                                                                     | 职责            |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------- |
| [db/src/threads/events.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/db/src/threads/events.ts?utm_source=chatgpt.com)                                     | 事件写入与事务处理     |
| [db/src/threads/event-stream.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/db/src/threads/event-stream.ts?utm_source=chatgpt.com)                         | 事件读取、订阅与游标    |
| [adapters/src/notifications/realtime.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/notifications/realtime.ts?utm_source=chatgpt.com)         | 跨进程实时通知       |
| [api/src/routes/threads.ts](https://github.com/elie222/rakazo/blob/74b5350a/apps/api/src/routes/threads.ts?utm_source=chatgpt.com)                                       | Thread 订阅 API |
| [web/src/pages/shell/chat/use-thread-sync.ts](https://github.com/elie222/rakazo/blob/74b5350a/apps/web/src/pages/shell/chat/use-thread-sync.ts?utm_source=chatgpt.com)   | Web 端同步       |
| [mobile/lib/thread/thread-sync.ts](https://github.com/elie222/rakazo/blob/74b5350a/apps/mobile/lib/thread/thread-sync.ts?utm_source=chatgpt.com)                         | Mobile 端同步    |
| [core/src/threads/thread-snapshot-events.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/core/src/threads/thread-snapshot-events.ts?utm_source=chatgpt.com) | 共享事件归约逻辑      |

## **7.3 Event 与 Message 的区别**

这是理解 Rakazo 实时架构的第一步。

一条 Message 可以是：

> 已经完成网站检查，共发现三处变化。

而 Event 可以是：

```
run.started
agent.tool.called
thread.progress
thread.message.created
run.completed
```

| 对象              | 用途                |
| --------------- | ----------------- |
| Message         | 保存用户与 Agent 的实际消息 |
| Event           | 记录并传播业务状态变化       |
| Run             | 保存一次 Agent 执行的状态  |
| Thread Snapshot | 某个聊天当前的可用状态视图     |

Event 可以推动客户端状态更新，但不是每一个 Event 都会产生一条聊天消息。

同时，这也不意味着 Rakazo 的所有数据库业务都是纯粹的 Event Sourcing。它仍然维护实际业务表，使用事件流辅助状态同步。

## **7.4 为什么要使用序列号 Seq？**

假设 Agent 在执行过程中产生如下事件：

| Seq | 事件 | 含义 |
| ---: | --- | --- |
| 101 | `run.started` | 任务开始 |
| 102 | `agent.tool.called` | 调用工具 |
| 103 | `thread.progress` | 更新执行进度 |
| 104 | `thread.message.created` | 生成回复 |
| 105 | `run.completed` | 执行完成 |

这些是示意事件序列。

如果客户端已经收到 Seq=102，断线后重新连接，就只需要查询：

```
SELECT *
FROM events
WHERE "threadId" = '目标Thread ID'
  AND seq > 102
ORDER BY seq ASC;
```

对应的源码是 `event-stream.ts` 中的：

```
export async function eventsAfter(
  prisma,
  threadId,
  cursor,
  limit?
) {
  return prisma.event.findMany({
    where: {
      threadId,
      seq: { gt: cursor }
    },
    orderBy: { seq: "asc" },
    ...(limit ? { take: limit } : {})
  });
}
```

**Cursor 就是客户端已经处理到的事件位置。**

它使客户端具备增量同步和断线重连的能力。

## **7.5 PostgreSQL LISTEN/NOTIFY**

源码：[packages/adapters/src/notifications/realtime.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/notifications/realtime.ts?utm_source=chatgpt.com#L49)

核心类：

```
class PostgresRealtimeFanout implements RealtimeFanout
```

发布通知时，最终调用：

```
await this.options.publisher.query(
  "SELECT pg_notify($1, $2)",
  [POSTGRES_CHANNEL, envelope]
);
```

另外的 API 或 Worker 实例通过 PostgreSQL `LISTEN` 接收通知。

其中 `event-stream.ts` 会发布类似下面的轻量信号：

```
realtime.publish(
  threadTopic(threadId),
  JSON.stringify({ cursor })
);
```

注意，**信号只需要携带事件位置，不需要携带完整聊天内容**。

因此，即使 API 有三个副本，所有实例也可以知道数据库发生了变化。

## **7.6 服务端事件流**

最核心的函数：

```
followThreadEvents()
```

实际执行过程可以简化为：

```
async function* followThreadEvents(threadId, cursor) {
  let seq = cursor;

  // 订阅数据库变化信号

  while (true) {
    const events = await eventsAfter(
      prisma, threadId, seq, 200
    );

    for (const event of events) {
      seq = event.seq;
      yield mapProductEvent(event);
    }

    // 等待下一次变化信号或补偿检查
  }
}
```

该版本实际配置：

| 参数                   | 默认值    |
| -------------------- | ------ |
| 每批读取事件               | 200 条  |
| 启用 Realtime 后的补偿检查间隔 | 30 秒   |
| 纯轮询模式检查间隔            | 400 毫秒 |
| 客户端订阅空闲超时            | 45 秒   |

PostgreSQL NOTIFY 本身不是可靠的持久化消息队列。如果通知丢失，事件仍然保存在数据库里，补偿查询可以重新发现它。

## **7.7 Web 和 App 如何更新聊天界面？**

Web 端使用：

```
rpc.threads.subscribe(
  { botId: active.id, cursor },
  { signal }
);
```

源码：[use-thread-sync.ts](https://github.com/elie222/rakazo/blob/74b5350a/apps/web/src/pages/shell/chat/use-thread-sync.ts?utm_source=chatgpt.com)

共享订阅逻辑：

[packages/core/src/threads/thread-subscription.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/core/src/threads/thread-subscription.ts?utm_source=chatgpt.com)

```
runThreadSubscription()
  ├── 加载初始 Snapshot
  ├── 从 Cursor 开始订阅
  ├── 接收 ProductEvent
  ├── applyEvent()
  │    └── reduceThreadSnapshot()
  ├── 更新 Cursor
  └── 断线时重连及恢复
```

不是每个事件都能直接通过 Reducer 完成全部状态更新。某些事件仍然会触发完整 Snapshot 的刷新。

## **7.8 完整时序图**

```mermaid
sequenceDiagram
    participant W as Worker
    participant D as PostgreSQL
    participant A as API
    participant C as Client
    C->>A: 获取 Thread Snapshot
    A-->>C: Snapshot + Cursor
    C->>A: subscribe(cursor)
    A->>D: 查询已有事件
    W->>D: 事务写入 Event seq=101
    W->>D: pg_notify 轻量变化信号
    D-->>A: NOTIFY
    A->>D: 查询 seq > 100
    D-->>A: Event 101
    A-->>C: 流式发送 Event
    Note over C: Reducer 更新界面
    C--xA: 网络断开
    W->>D: 继续写入 102、103
    C->>A: 重新订阅 cursor=101
    A->>D: 查询 seq > 101
    D-->>A: 返回 102、103
    A-->>C: 重放 102、103
```

## **7.9 动手实验：模拟断线恢复**

### 事件同步模拟器

<div id="event-sync" class="rakazo-panel">
  <p role="status"><strong class="rakazo-state" data-status>客户端在线</strong> · Cursor = <code data-cursor>102</code></p>
  <div class="rakazo-grid">
    <div class="rakazo-card">
      <strong>服务端事件库</strong>
      <ul>
        <li>Seq 101 · <code>run.started</code></li>
        <li>Seq 102 · <code>agent.tool.called</code></li>
        <li data-visible-stage="1" hidden>Seq 103 · <code>thread.progress</code></li>
        <li data-visible-stage="1" hidden>Seq 104 · <code>thread.message.created</code></li>
        <li data-visible-stage="1" hidden>Seq 105 · <code>run.completed</code></li>
      </ul>
    </div>
    <div class="rakazo-card">
      <strong>客户端</strong>
      <ul>
        <li>Seq 101 · <code>run.started</code></li>
        <li>Seq 102 · <code>agent.tool.called</code></li>
        <li data-visible-stage="2" hidden>Seq 103 · <code>thread.progress</code></li>
        <li data-visible-stage="2" hidden>Seq 104 · <code>thread.message.created</code></li>
        <li data-visible-stage="2" hidden>Seq 105 · <code>run.completed</code></li>
      </ul>
    </div>
  </div>
  <div class="rakazo-controls">
    <button type="button" data-next>断开客户端并继续执行任务</button>
    <button type="button" data-reset disabled>重置</button>
  </div>
</div>

真实环境中，可以让 Agent 执行一分钟以上的任务，然后断开浏览器网络，等待任务完成再恢复网络。

通过 SQL 查看事件：

```
SELECT seq, type, "runId", "createdAt"
FROM events
WHERE "threadId" = 'YOUR_THREAD_ID'
ORDER BY seq DESC
LIMIT 50;
```

再运行实际仓库中的测试：

```
pnpm exec vitest run \
  packages/db/src/threads/event-stream.test.ts \
  packages/core/src/threads/thread-subscription.test.ts \
  packages/core/src/threads/thread-snapshot-events.test.ts
```

**本课结论：实时通信的可靠性来自持久化状态和事件重放，而不是客户端连接一直保持在线。**
