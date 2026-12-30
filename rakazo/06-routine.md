---
title: "第 6 课：Routine 定时任务、Cron、后台 Run 与失败恢复"
layout: default
permalink: /rakazo/06-routine.html
---

# 第 6 课：Routine 定时任务、Cron、后台 Run 与失败恢复

[上一篇：第 5 课](/rakazo/05-context-memory.html) | [课程目录](/rakazo/) | [下一篇：第 7 课](/rakazo/07-realtime.html)

> 源码版本：[`74b5350a`](https://github.com/elie222/rakazo/tree/74b5350a1f6db16e5d8b495fa7d510e21c377929)。建议学习：120 分钟。流程图和代码摘录省略部分异常/权限分支；实验用于独立测试环境。

**学习目标**：理解在没有用户在线、没有沙箱运行时，系统如何在指定时间主动执行任务，并可靠地交付结果。

## 1. Routine 不是沙箱里的 crontab

Routine 是持久化 Agent 指令、触发规则、用户身份和执行配置。一个 Routine 对应多个 Run；一个 Run 又可能有多个 Attempt。

| routines 字段 | 意义 |
|---|---|
| spaceId、botId、userId、threadId | 所属身份与执行位置 |
| prompt、name、crons、timezone | 工作内容与时间规则 |
| active、lastRunAt、nextRunAt、endsAt | 调度状态 |
| notify、inChat、sendToMessagingApp | 运行模式及交付偏好 |
| watch、watchState | 变化检测 |
| accountFailures、failurePaused | 持续故障处理 |

## 2. 源码地图

| 文件 | 重点 |
|---|---|
| [`apps/api/src/routes/routines.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/apps/api/src/routes/routines.ts) | 创建、编辑、手动执行 |
| [`apps/api/src/routines/routines.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/apps/api/src/routines/routines.ts) | assertRoutineSchedule、routineNextRunAt、routineRowData |
| [`packages/adapters/src/tools/schedule-tools.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/tools/schedule-tools.ts) | createScheduleFromTool |
| [`packages/core/src/routines/schedule.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/core/src/routines/schedule.ts) | Croner、nextRoutineRunDateAcross |
| [`packages/adapter-kit/src/background-jobs.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapter-kit/src/background-jobs.ts) | routineWakeupJob、routineRetryJob |
| [`packages/adapters/src/runs/wakeups/wakeup.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/wakeups/wakeup.ts) | GraphileJobPublisher、GraphileJobWorkerHost |
| [`packages/adapters/src/runs/wakeups/background-job-handlers.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/wakeups/background-job-handlers.ts) | routine.wakeup、routine.retry |
| [`packages/adapters/src/runs/assembly/run-routines.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/assembly/run-routines.ts) | wakeRoutine、scheduleRoutineRetry、retryRoutineRun |
| [`packages/adapters/src/routines/routine-coalescing.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/routines/routine-coalescing.ts) | findPendingRoutineTick、routineTimerNonce |
| [`packages/adapters/src/runs/wakeups/job-reconciler.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/wakeups/job-reconciler.ts) | createJobReconciler |

创建入口既可以是 API，也可以是 Agent 的 schedule_create Tool。先验证规则并计算具体的 nextRunAt，保存 Routine，再安排 routine.wakeup。Cron 用于计算时间，不为每个用户启动常驻 Cron 进程。多规则取合适的下一次时间；@once 是一次性触发标记，不可与其他 Cron 混用。单一非整除时间间隔的 recurrence 还会保持计划锚点。过期恢复通常推进到当前之后的下一个时间，而非逐个补跑全部漏掉的周期。

## 3. Graphile Worker Job

接口中 routineWakeupJob 的关键语义如下（教学摘录）：

```ts
{
  name: "routine.wakeup",
  payload: { routineId, scheduledFor: scheduledFor.toISOString() },
  availableAt: scheduledFor,
  replaceKey: "routine:" + routineId
}
```

GraphileJobPublisher.enqueue 将 availableAt 映射为 runAt，replaceKey 映射为 jobKey，再调用 addJob。enqueueIn 允许与 PostgreSQL 业务事务共同提交。Job key 可替换过时的唤醒、保留仍有效的重试 backoff。

普通调度任务经 Graphile Worker；新 Run 的 run.continue 通常由 RunJobPublisher 拦截，通过 RunStarter 直接启动，而不是再等待长期 Agent 工作池（见第 2 课）。

## 4. 关键：wakeRoutine 的原子认领

先读取 Routine，检查 active、Space 是否暂停/删除、bot 权限、当前 nextRunAt 与 Job.scheduledFor 是否相同。旧的 09:00 Job 不应触发已经改到 10:00 的任务。

事务中的核心操作（简化）：

```ts
const updated = await tx.routine.updateMany({
  where: { id: routine.id, active: true, nextRunAt: scheduledAt },
  data: { lastRunAt: new Date(), nextRunAt }
});
if (updated.count !== 1) return null;
// 同一事务再创建 queued Run；实际源码还考虑所有者、配置及结束条件。
```

只有成功认领的 Worker 才创建 Run。这通过旧值条件形成 CAS，另有周期性 timer nonce：

```text
routine-timer:<routineId>:<scheduledFor>
```

runs 有 spaceId + clientNonce 唯一约束。任务合并可复用未被尝试执行且配置相同的周期 Run；已有执行则可能跳过重叠周期；手动、事件触发或重试不简单地归为同类。符合条件的无人回答等待也可由新周期替换。

```mermaid
sequenceDiagram
    participant API
    participant D as PostgreSQL
    participant G as Graphile Worker
    participant R as Run Engine
    participant L as LLM
    participant S as Sandbox
    API->>D: save Routine + nextRunAt
    API->>G: schedule wakeup
    G->>D: due job, validate occurrence
    G->>D: transaction: advance schedule + queued Run
    G->>R: wakeRun / RunStarter
    G->>G: schedule next occurrence
    R->>D: claim Run Lease
    R->>L: turn
    opt Needs Computer
        R->>S: lease + lazy provision
        S-->>R: tool result
    end
    R->>D: finalize
    R->>R: deliver visible messages
```

当 inChat=false（默认）时，可与聊天并行，并主要使用近期历史和该 Routine 的此前结果；inChat=true 则按聊天规则等待及使用更广历史。沙箱仍需要计算租约，不代表任意并行操作。

## 5. Watch 与主动消息

[`packages/adapters/src/routines/routine-watch.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/routines/routine-watch.ts) 的 tickRoutineWatch 在创建 Run 前检查文件、命令结果、MCP 或事件变化。基线和无变化可能只更新 watchState、nextRunAt，不调用模型；需要 Computer 的检查仍可唤醒沙箱。

Run 结束时 [`packages/adapters/src/runs/lifecycle/run-complete.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/lifecycle/run-complete.ts) 调用 finalizeRun，保存结果并触发必要通知。[`packages/adapters/src/runs/lifecycle/run-notifications.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/lifecycle/run-notifications.ts) 处理 App 消息与 Push 偏好；[`packages/adapters/src/messaging/messaging-delivery.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/messaging/messaging-delivery.ts) 和 [`packages/adapters/src/messaging/messaging-outbound-queue.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/messaging/messaging-outbound-queue.ts) 处理链接的消息平台，通过 messaging_outbound、messaging.reply、messaging.send 做交付及补偿。外部发送失败不应把 Agent 已完成的工作整个再跑一次。静默 Run 可不发消息。

## 6. 失败恢复的五层设计

| 层级 | 功能 |
|---|---|
| Graphile Job | Job 本身错误时延迟重试 |
| Run Attempt | lease/fence、heartbeat、恢复扫描 |
| Routine Retry | 符合条件的模型暂时性错误后创建新 Run |
| Backoff / Pause | 持续模型账户或计算资源故障调整时间或暂停 |
| Reconciler | 查找遗漏的持久任务、过期锁等 |

scheduleRoutineRetry 只针对符合条件的 TransientModelError：原 Run 没有 retryOfRunId、没有已记录工具调用和 Bot 消息，下一次正常发生也不临近。至少延迟 12 分钟，考虑 provider rate limit reset；下一次正常 Run 距重试时间 30 分钟以内时跳过。retryRoutineRun 创建新 queued Run，retryOfRunId 唯一。防止已经发邮件、修改数据的任务被粗暴重跑。

[`packages/adapters/src/routines/routine-backoff.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/routines/routine-backoff.ts) 初始账户退避为 5 分钟，指数增长、最多 24 小时；下次时间还取决于 Cron 和恢复时间。
[`packages/adapters/src/routines/routine-failure-pause.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/routines/routine-failure-pause.ts) 对符合条件的连续同类失败通常 5 次暂停，明确需重新登录的情况可能 1 次暂停。

Reconciler 默认扫描间隔 30 秒，批大小 100，Routine lookahead 60 秒；用 PostgreSQL advisory lock 选领导者，enqueueCurrentRoutineWake 再次锁定当前 occurrence，保留匹配 wake 的 backoff。RunWorkerHost 还有默认 5 秒的独立恢复扫描。

## 7. 观察数据库

```sql
SELECT id, name, active, crons, timezone, "lastRunAt", "nextRunAt",
       "accountFailures", "failurePaused"
FROM routines ORDER BY "createdAt" DESC;

SELECT id, status, "routineId", "clientNonce", "retryOfRunId", "wakeAt"
FROM runs WHERE trigger='routine' ORDER BY "createdAt" DESC LIMIT 20;

SELECT j.id, t.identifier, j.key, j.run_at, j.attempts, j.max_attempts,
       j.locked_at, j.last_error
FROM graphile_worker._private_jobs j
JOIN graphile_worker._private_tasks t ON j.task_id=t.id
WHERE t.identifier IN ('routine.wakeup','routine.retry','computer.sleep','messaging.reply')
ORDER BY j.run_at;
```

Graphile 内部表不是稳定应用接口，仅用于本版本的测试诊断；成功 Job 可能已经移除。

## 8. 实验

创建每分钟文字提醒的 Routine，观察 nextRunAt 与 Run。再创建需要 terminal 的测试任务比较 Computer 是否启动。停止所有负责调度的测试 Worker 三个周期，再恢复，验证恢复、任务合并和是否重复触发。不要测试有真实外部副作用的自动重试。

```bash
pnpm exec vitest run \
  packages/core/src/routines/schedule.test.ts \
  packages/adapters/src/routines/routine-scheduling.test.ts \
  packages/adapters/src/routines/routine-lateness.test.ts \
  packages/adapters/src/routines/routine-backoff.test.ts \
  packages/adapters/src/runs/wakeups/job-reconciler.test.ts
```

---

[上一篇：第 5 课](/rakazo/05-context-memory.html) | [课程目录](/rakazo/) | [下一篇：第 7 课](/rakazo/07-realtime.html)
