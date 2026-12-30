---
title: "第 5 课：上下文工程、记忆、检索与 Compaction"
layout: default
permalink: /rakazo/05-context-memory.html
---

# 第 5 课：上下文工程、记忆、检索与 Compaction

[上一篇：第 4 课](/rakazo/04-sandbox.html) | [课程目录](/rakazo/) | [下一篇：第 6 课](/rakazo/06-routine.html)

> 源码版本：[`74b5350a`](https://github.com/elie222/rakazo/tree/74b5350a1f6db16e5d8b495fa7d510e21c377929)。建议学习：90–120 分钟。流程图和代码摘录省略部分异常/权限分支；实验用于独立测试环境。

**学习目标**：弄清模型真实收到的上下文从哪里来，区分短期对话、持久记忆、语义召回、工具结果和压缩摘要。

## 1. Context 组成

```mermaid
flowchart TD
    A[Bot / System instructions] --> P[Turn Prompt]
    B[Recent messages + history summary] --> P
    C[User task / Routine instructions] --> P
    D[Memory and relevant recalled content] --> P
    E[Enabled tools and skills] --> P
    F[Files / Computer / other context] --> P
    P --> L[LLM]
    L --> T[Tool Call / Result]
    T --> L
```

历史并非全部拼接。模型上下文受窗口、成本、任务相关性影响；运行过程中也会因为工具结果或 checkpoint 发生变化。

关键源码：

| 文件 | 作用 |
|---|---|
| [`packages/adapters/src/runs/assembly/run-assembly-records.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/assembly/run-assembly-records.ts) | runHistoryReach，确定历史范围和记录 |
| [`packages/adapters/src/runs/assembly/run-assembly-history.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/assembly/run-assembly-history.ts) | readThreadHistory、loadTurnContext |
| [`packages/adapters/src/runs/assembly/run-assembly-context.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/assembly/run-assembly-context.ts) | buildTurnPrompt、loadPromptHistory |
| [`packages/adapters/src/runtime/pi/pi-runtime-history.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runtime/pi/pi-runtime-history.ts) | Pi 历史转换 |
| [`packages/adapters/src/memory/memory-context.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/memory/memory-context.ts) | loadAgentMemoryContext、readAgentMemory |
| [`packages/adapters/src/memory/recall-query.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/memory/recall-query.ts) | runRecallQuery |
| [`packages/adapters/src/memory/conversation-memory.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/memory/conversation-memory.ts) | retainRunConversation |
| [`packages/adapters/src/runtime/context/history-compaction.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runtime/context/history-compaction.ts) | compactHistory、selectCompactedHistory |

## 2. 几种记忆要严格区分

| 信息 | 含义 |
|---|---|
| Thread Message | 原始聊天历史、业务记录 |
| History Compaction Summary | 对历史事件的摘要，用于缩短上下文 |
| Agent Memory | 可读取和维护的长期记忆，例如 Markdown 记忆 |
| Semantic memory | 可选的语义记忆 Provider、按 run 的身份和作用域召回 |
| Run Checkpoint | 恢复某个未完成执行所需的 checkpoint，不能用摘要代替 |
| Artifact / Home | 文件及工作环境，不自动成为所有模型上下文 |

不同的记忆来源有不同的权限、持久化和更新周期。不要把全部聊天历史永远存进模型 Prompt，也不要把「有向量检索」等同于完整记忆能力。

## 3. 上下文装配

readThreadHistory() 读取适用于当前 Run 的消息范围，再根据 compaction cursor 和当前任务选取摘要与最近历史。默认独立后台 Routine 的历史范围较窄，会优先看到自己的此前结果与近期聊天，而聊天模式的 Routine 则按普通聊天历史范围准备。

loadTurnContext() 加载当前任务、记忆召回、附件和必要的相关记录；buildTurnPrompt() 添加可用 Skill、Computer 指令以及当前任务指令。Pi Runtime 在模型轮次之间继续保存当前 turn 内的工具调用与结果，必要时处理 checkpoint。

## 4. 历史压缩

核心文件：[`packages/adapters/src/runtime/context/history-compaction.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runtime/context/history-compaction.ts)。

实际常量：

- COMPACTION_BATCH_SIZE = 50
- HISTORY_WINDOW_SIZE = 50
- LEGACY_HISTORY_WINDOW_SIZE = 200

上述是实现中的批量/窗口参数，不等于所有模型的 token 窗口，也不等于每个 Run 一定读取固定数量消息。

关键函数 shouldEnqueueCompaction、nextCompactionBatchRange、selectCompactedHistory、compactHistory。典型处理：任务结束安排 history.compact；读取前次摘要、待压缩范围和 generation；调用模型总结；校验旧版本，再提交新的摘要与 cursor。若摘要过长等情况，可以设置重试阈值。并发清空历史或其他压缩不能随意覆盖旧 generation。

数据库字段（threads）：

| 字段 | 含义 |
|---|---|
| historyCompactedUpToSeq | 已摘要覆盖的消息位置 |
| historyCompactionSummary | 累计历史摘要 |
| historyCompactionGeneration | 压缩世代 / 并发保护 |
| historyCompactionRetryAfterSeq | 过早重复压缩的控制 |
| nextMessageSeq | 消息序号分配位置 |

原始 Message 与 Prompt 的缩减是两回事。摘要不保证完整保留每个细节，需要时仍应通过历史检索查证。

```mermaid
sequenceDiagram
    participant E as Run completion
    participant J as history.compact Job
    participant D as PostgreSQL
    participant L as Model
    E->>J: schedule compaction
    J->>D: read summary, range, generation
    J->>L: previous summary + old transcript
    L-->>J: new summary
    J->>D: conditional update summary + cursor
    Note over D: Next turn combines summary with recent history
```

## 5. Memory 的异步保存

在配置相应语义或长期 Memory Provider 时，完成 turn 后可以提交可信范围的对话内容；conversation-memory.ts 中的 retainRunConversation / settleRetainedConversation 及 memory.retain-turn、memory.submit-turn 等 Job 处理后续提交与恢复。对话删除、撤回、连接变化需要明确作用域与世代，不能让旧后台任务把已清除内容重新写入。

## 6. 动手实验

使用虚构信息进行长对话，例如“测试项目代号 Cedar-01”，后续询问它的项目背景；逐步累计对话，再观察自然达到压缩条件后的状态。

```sql
SELECT id, "nextMessageSeq", "historyCompactedUpToSeq",
       "historyCompactionGeneration",
       length("historyCompactionSummary") AS stored_summary_length
FROM threads WHERE id = 'YOUR_THREAD_ID';
```

启用内容加密时长度可能是密文长度，不能当成模型 token 数。不要通过 SQL 改写压缩 cursor。

```bash
pnpm exec vitest run \
  packages/adapters/src/runtime/context/history-compaction.test.ts \
  packages/adapters/src/runs/assembly/run-assembly-history.test.ts \
  packages/adapters/src/memory/memory-context.test.ts
```

思考：如果历史越来越长，哪些数据适合留在最近历史，哪些适合摘要，哪些需要通过检索和长期记忆复用？

---

[上一篇：第 4 课](/rakazo/04-sandbox.html) | [课程目录](/rakazo/) | [下一篇：第 6 课](/rakazo/06-routine.html)
