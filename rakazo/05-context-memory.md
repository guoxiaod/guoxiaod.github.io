---
title: "第五课：Rakazo 上下文工程、历史压缩与长期记忆"
layout: default
permalink: /rakazo/05-context-memory.html
---

# 第五课：Rakazo 上下文工程、历史压缩与长期记忆

> 源码精读 · Commit `74b5350a` · 建议学习时间 90–120 分钟

继续基于前四课固定的 [Rakazo GitHub 源码版本](https://github.com/elie222/rakazo/tree/74b5350a)。

第四课，我们解决了 Agent 如何通过 Sandbox 执行任务，以及如何保证计算机休眠后文件不会丢失的问题。

第五课，我们研究另一个核心问题：

**如果一个 Agent 已经陪伴用户工作了半年，产生了几万条消息，它如何控制模型上下文的长度，同时记住用户的需求、偏好和过去发生的事情？**

这一课特别适合解决之前使用 Hermes 时遇到的上下文不断增长、需要频繁开启新会话的问题。

## 一、学习路线

- [ ] 区分 Thread、Run、Message 与 Pi Session
- [ ] 理解每次模型调用的上下文组装过程
- [ ] 掌握 Token Budget 与上下文裁剪
- [ ] 理解历史消息 Compaction 机制
- [ ] 掌握 MEMORY.md 的存储和读写
- [ ] 理解 recall_memory 与历史消息检索
- [ ] 了解外部 Memory Provider 的工作原理
- [ ] 通过源码测试与数据库观察验证

---

## 二、先理解 Rakazo 的四层记忆体系

Rakazo 并不是把所有用户信息写进一个不断增长的 Prompt。

它将原始聊天记录、压缩摘要、长期记忆和当前运行上下文区分开来。

```mermaid
flowchart TD
    subgraph Sources["持久化知识来源"]
        A["原始历史消息<br/>PostgreSQL / Message"]
        B["历史摘要<br/>Thread Compaction"]
        C["长期记忆<br/>MEMORY.md"]
        D["外部语义记忆<br/>Semantic Memory Provider"]
    end
    A --> E
    B --> E
    C --> E
    D --> E
    E["Context Assembly<br/>读取、权限过滤、选择、预算控制"]
    E --> F
    subgraph F["Pi Agent 当前上下文"]
        F1["System Prompt + Tools"]
        F2["历史摘要 + 最近消息"]
        F3["选中的长期记忆 + 本轮请求"]
        F4["本轮 Tool Calls / Tool Results"]
    end
    F --> G["LLM 模型调用"]
```

| 信息类型 | 作用 | 是否跨 Run 保存 |
|---|---|---|
| 原始 Message | 保存实际对话内容 | 是 |
| Compaction Summary | 压缩较早的聊天历史 | 是 |
| Memory Document | 保存长期有价值的事实和偏好 | 是 |
| Pi 当前上下文 | 供模型理解和执行本次任务 | 按需重建、部分通过 checkpoint 保存 |
| Computer Home | 保存项目、文档、浏览器 Profile 等 | 是 |

尤其注意最后一项：第四课的 Computer Home 与第五课的 Memory 是不同系统。

某个 Python 文件保存在 Sandbox 中，不等于模型已经把这个文件的内容加入上下文；同样，用户的长期偏好保存在 Memory Document 中，也不需要启动 Sandbox 才能读取。

---

## 三、数据库模型：Rakazo 如何记录一段长期对话

源码：[packages/db/prisma/schema.prisma](https://github.com/elie222/rakazo/blob/74b5350a/packages/db/prisma/schema.prisma)

### 3.1 Thread、Message 和 Run 的关系

```mermaid
erDiagram
    SPACE ||--o{ BOT : owns
    SPACE ||--o{ THREAD : contains
    THREAD ||--o{ MESSAGE : contains
    THREAD ||--o{ RUN : executes
    MESSAGE ||--o{ RUN : triggers
    BOT ||--o{ MEMORY_DOCUMENT : remembers
    MEMORY_DOCUMENT ||--o{ MEMORY_REVISION : versions
```

假设用户连续发送三次消息：

```text
用户：我们公司使用 Azure。
Bot：好的，我知道了。

用户：帮我部署一个 FastAPI 服务。
Bot：已经完成部署。

用户：把服务扩展为三个副本。
Bot：已经扩展。
```

在数据库中，可能对应：

- 1 个 Thread；
- 3 个普通对话 Run；
- 6 条用户和 Bot 消息；
- 若干 Run Attempt 和 Tool 执行事件；
- 1 个或者多个 Memory Document。

每次用户发送新消息，通常会触发新的 Run，但 Thread 可以长期保持不变。

### 3.2 Thread 表中的关键字段

源码：[schema.prisma#L1569-L1612](https://github.com/elie222/rakazo/blob/74b5350a/packages/db/prisma/schema.prisma#L1569-L1612)

```prisma
model Thread {
  id                             String
  spaceId                        String
  botId                          String?
  nextMessageSeq                 Int
  historyCompactedUpToSeq        Int?
  historyCompactionSummary       String?
  historyCompactionGeneration    Int
  historyCompactionRetryAfterSeq Int?
  visibleTurnCacheJson           String?

  // 省略其他字段
}
```

| 字段 | 作用 |
|---|---|
| `nextMessageSeq` | 下一条消息的序列号 |
| `historyCompactedUpToSeq` | 历史压缩已经覆盖到的位置 |
| `historyCompactionSummary` | 已压缩的历史摘要 |
| `historyCompactionGeneration` | 防止旧压缩任务覆盖已经清空的会话 |
| `historyCompactionRetryAfterSeq` | 摘要过大时延后再次压缩 |
| `visibleTurnCacheJson` | 用于验证历史前缀复用的摘要信息 |

`historyCompactionGeneration` 可以理解为会话历史的代际标记，解决的是清空聊天与正在执行的历史摘要任务之间的并发冲突。

### 3.3 Message 表中的关键字段

源码：[schema.prisma#L1639-L1682](https://github.com/elie222/rakazo/blob/74b5350a/packages/db/prisma/schema.prisma#L1639-L1682)

| 字段 | 作用 |
|---|---|
| `id` | 消息唯一标识 |
| `threadId` | 所属会话 |
| `seq` | 会话内的消息顺序 |
| `role` | user、bot、system 等 |
| `blocks` | 文本、图片、文件、工具步骤等结构化消息 |
| `runId` | 关联的 Run |
| `toolHistory` | Bot 的工具调用及结果重放信息 |
| `searchTokens` | 支持加密消息检索的索引字段 |

注意，Rakazo 不是只保存一段用户文字和一段模型回复，还能保存与工具调用有关的历史信息。

这是后面 Agent 能够追溯自己以前执行过哪些操作的重要基础。

---

## 四、用户发消息之后，模型上下文是怎么组装的？

### 4.1 核心调用链

入口文件：

[packages/adapters/src/runs/assembly/run-assembly.ts#L32-L214](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runs/assembly/run-assembly.ts#L32-L214)

关键函数：`assembleRunTurn()`。

其内部 `assemble()` 负责准备运行所需的历史、模型、工具和上下文。

本课建议按照下面的顺序阅读：

| 顺序 | 源码文件 | 函数 |
|---|---|---|
| 1 | [run-assembly-records.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runs/assembly/run-assembly-records.ts) | `loadRunRecords()` |
| 2 | [run-assembly-history.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runs/assembly/run-assembly-history.ts#L87) | `readThreadHistory()` |
| 3 | 同上 | `loadTurnContext()` |
| 4 | [run-assembly-context.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runs/assembly/run-assembly-context.ts#L356) | `buildTurnPrompt()` |
| 5 | [run-model-turn.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runs/turn/run-model-turn.ts) | 构建 `AgentRunRequest` |
| 6 | [pi-runtime-turn.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runtime/pi/pi-runtime-turn.ts#L56) | `preparePiTurn()` |
| 7 | [runtime-context.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runtime/context/runtime-context.ts#L192) | `createRuntimeContextPolicy()` |

### 4.2 第一步：读取历史消息

`loadRunRecords()` 首先判断这次 Run 应该读取多少历史。

源码：

```typescript
const historyLimit =
  historyReach === "recent"
    ? ROUTINE_RECENT_MESSAGES
    : LEGACY_HISTORY_WINDOW_SIZE;
```

对应常量：

```typescript
ROUTINE_RECENT_MESSAGES = 10;

LEGACY_HISTORY_WINDOW_SIZE = 200;
```

默认普通聊天的历史加载窗口可以达到 200 条消息，而某些后台 Routine 只需要较短的历史窗口。

注意这里的 200 条是**历史加载阶段的数量限制**，不是模型最终一定会接收 200 条消息。

如果 Thread 已经存在有效的历史摘要，React Native、Web 等客户端仍可以显示原始历史，但服务端在适用条件下可以直接从压缩游标之后读取。

### 4.3 第二步：将历史转换为 Agent 消息

`readThreadHistory()` 负责：

1. 读取数据库中的原始消息。
2. 判断当前 Run 有权读取哪些内容。
3. 根据消息角色进行转换。
4. 为多人对话添加发言者标识。
5. 选择允许重放的历史 Tool Calls 和 Tool Results。
6. 排除仍等待其他 Run 处理的消息。
7. 选择有效的 Compaction Summary。

例如数据库中可能是：

```json
{
  "role": "bot",
  "seq": 15,
  "blocks": [
    {
      "kind": "text",
      "text": "已经完成部署。"
    }
  ]
}
```

转换后的 Agent 历史记录可能表现为：

```json
{
  "role": "assistant",
  "seq": 15,
  "content": "已经完成部署。"
}
```

这是简化示例，真实记录还可能包含 speaker、transcript、segments 等字段。

### 4.4 第三步：加载长期记忆

在 `loadTurnContext()` 中，Rakazo 会并行读取多种上下文：

```typescript
await Promise.all([
  discoveredPromise,
  loadCurrentTurnImages(...),
  loadAgentMemory(...),
  loadAgentScratchpadContext(...),
  recallPromise,
  loadCurrentRunImageMessages(...),
]);
```

这里体现了 Run 组装阶段的性能优化：不同数据来源并不一定需要串行读取。

其中：

- `loadAgentMemory()` 读取本地持久化 Memory。
- `recallPromise` 在符合条件时从外部 Memory Provider 召回。
- Scratchpad 帮助提供尚未完成的工作等上下文。
- 图片独立加载并根据模型能力处理。

### 4.5 第四步：组装 Prompt 和 History

在 `buildTurnPrompt()` 中：

```typescript
const runtimeHistory = [
  ...historicalContext,
  ...historyWithImages,
  ...recalledContext,
];
```

三部分分别表示：

- 较早历史的压缩摘要；
- 当前选择的原始历史；
- 本次请求召回的外部记忆。

随后 `run-model-turn.ts` 构造最终的 `AgentRunRequest`：

```typescript
{
  botId: bot.id,
  threadId: thread.id,
  runId,

  prompt: turnData
    ? `${prompt}\n\n${turnData}`
    : prompt,

  history: runtimeHistory,

  contextStrategy: deps.contextStrategy,

  currentTurnImages,

  // 其他模型、工具和运行参数
}
```

特别重要：**本次选择的长期记忆被放在当前 Run 的动态 Prompt 中，而不是直接写进永久不变的 System Prompt。**

这样可以减少记忆和当前时间变化对模型 Prompt Cache 前缀的影响。

### 4.6 完整时序图

```mermaid
sequenceDiagram
    participant U as 用户
    participant R as Run Engine
    participant DB as PostgreSQL
    participant M as MemoryStore
    participant E as External Memory
    participant P as Pi Runtime
    participant L as LLM

    U->>R: 发送新消息
    R->>DB: 保存 Message / 创建 Run
    R->>DB: 加载 Thread、Bot 和历史
    DB-->>R: 历史消息及已有摘要
    par 读取本地记忆
        R->>M: loadAgentMemory()
        M-->>R: Memory Documents
    and 符合条件时语义召回
        R->>E: recall()
        E-->>R: 相关记忆
    end
    R->>R: buildTurnPrompt()
    R->>R: 构建 AgentRunRequest
    R->>P: runtime.run()
    P->>P: preparePiTurn()
    P->>P: 选择上下文并检查预算
    P->>L: System + Tools + Messages
    L-->>P: Tool Call 或回答
    P-->>R: 最终结果
    R->>DB: 保存 Bot Message
```

---

## 五、Context Window 与 Token Budget

第三课我们学习了 Agent Loop：

```text
调用模型
  → 调用工具
  → 追加工具结果
  → 再次调用模型
  → 再次调用工具
  → ……
```

这里有一个天然的问题。

假设一个网页操作任务，每次 `computer_observe` 都返回截图，每次 `browser_snapshot` 都返回网页文本，连续执行几十次之后，即使用户没有继续发送消息，当前 Run 的上下文也会持续增长。

Rakazo 必须解决的不仅是跨 Run 的历史增长，还包括**单次 Run 内的上下文增长**。

### 5.1 如何计算输入预算

源码：[context-selection.ts#L738-L790](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runtime/context/context-selection.ts#L738-L790)

核心函数：`selectContext()`。

源码中的预算公式：

```typescript
const available = Math.floor(
  options.budget.contextWindow
    - options.budget.outputReserve
    - fixed
);
```

可以理解为：

```text
消息可用 Token
= 模型 Context Window
- 输出预留
- System Prompt
- Tools Schema
- 其他固定上下文
```

### 5.2 动手调整模型上下文预算

调整下列教学假设值，观察消息预算和剩余历史预算如何变化。单位为 Token。

<form id="context-budget" class="rakazo-panel" data-rakazo-calculator="context-budget">
  <div class="rakazo-grid rakazo-fields">
    <label>Context Window<input type="number" name="capacity" min="0" value="128000" required></label>
    <label>System Prompt / 固定上下文<input type="number" name="system" min="0" value="12000" required></label>
    <label>Tool Schemas<input type="number" name="tools" min="0" value="24000" required></label>
    <label>输出预留<input type="number" name="reserve" min="0" value="16000" required></label>
    <label>当前任务及工具结果<input type="number" name="current" min="0" value="28000" required></label>
  </div>
  <div class="rakazo-grid rakazo-metrics">
    <div class="rakazo-card rakazo-metric">
      <strong id="context-available-label">消息预算</strong>
      <output name="available" aria-labelledby="context-available-label">76,000</output>
    </div>
    <div class="rakazo-card rakazo-metric">
      <strong id="context-history-label">剩余历史预算</strong>
      <output name="history" aria-labelledby="context-history-label">48,000</output>
    </div>
  </div>
</form>

```mermaid
flowchart TD
    A["Context Window：128,000"] --> B["扣除 System：12,000"]
    B --> C["扣除 Tool Schemas：24,000"]
    C --> D["扣除输出预留：16,000"]
    D --> E["消息预算：76,000"]
    E --> F["扣除当前任务及工具结果：28,000"]
    F --> G["剩余历史预算：48,000"]
```

保持上述其他参数不变，尝试更换模型容量：

| 模型容量 | 消息预算 | 剩余历史预算 | 说明 |
|---:|---:|---:|---|
| 32,000 | -20,000 | -48,000 | 固定内容和输出预留已经超限 |
| 64,000 | 12,000 | -16,000 | 当前任务已经超限 |
| 128,000 | 76,000 | 48,000 | 仍有历史空间 |
| 200,000 | 148,000 | 120,000 | 仍有更多历史空间 |

自己调整输入可以使用以下计算式：

```text
available = contextWindow - systemTokens - toolTokens - outputTokens
historical = available - liveTokens
```

- 如果 `available < 0`，模型容量不足以放入固定指令、工具和输出预留，即使清空历史也无法解决。
- 如果 `available >= 0` 但 `historical < 0`，当前任务已经超出消息预算，需要压缩工具结果或调整模型容量。
- 如果 `historical >= 0`，剩余空间可以用于保留历史消息，但实际源码还会根据上下文策略进一步筛选。

实际系统还会估算图片 Token、消息协议开销，并依据模型约束计算有效的输出预留。因此计算器不是精确的 Provider Tokenizer。

### 5.3 哪些上下文不能随意裁剪？

`selectContext()` 特别保护：

- System Message。
- 当前用户请求。
- 尚未被模型读取的最新工具调用及结果。
- 最后的完整消息组。
- 在当前任务中受到保护的上下文。

例如：

```text
Assistant:
  tool_call(id=call_123, name=shell)

Tool:
  tool_result(id=call_123)
```

这两部分有协议上的对应关系。

不能随意删掉 Tool Call，只留下 Tool Result，否则可能导致模型 API 拒绝请求，或者模型误解当前任务进度。

---

## 六、Rakazo 的四种 Context Strategy

这是这个 commit 中非常重要的设计更新。

源码：[packages/adapter-kit/src/agent-runtime.ts#L177-L178](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapter-kit/src/agent-runtime.ts#L177-L178)

```typescript
export type AgentContextStrategy =
  | "current"
  | "retrieval"
  | "snapshots"
  | "cache-aware";

export const DEFAULT_CONTEXT_STRATEGY =
  "retrieval";
```

**这个版本的默认策略是 retrieval，并不是传统的不断追加历史、达到阈值后自动摘要。**

| 策略 | 工作原理 |
|---|---|
| `current` | 保留较完整的当前上下文，作为传统对照策略 |
| `retrieval` | 保留最近对话与部分早期上下文，缺少事实时检索原文 |
| `snapshots` | 用压缩的历史导航目录代替部分早期原文 |
| `cache-aware` | 根据模型缓存能力和预计缓存命中情况选择更适合的上下文 |

源码：[runtime-context.ts#L333-L676](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runtime/context/runtime-context.ts#L333-L676)。

其中，配置了有效模型 Cache 保留窗口的连接，在满足条件且没有显式覆盖策略时，可以自动进入 `cache-aware`。

### 6.1 默认 retrieval 如何工作？

源码中近期对话选择的重要参数：

```typescript
recentExchanges: 8 + laterUserMessages
```

它以近期约八个 exchange 作为重要保留范围，同时根据实际预算与消息完整性进行调整，并不是无条件截取八条数据库记录。

早期历史保留空间还受到：

```typescript
const shortHistoryAllowance = Math.min(
  16_384,
  Math.max(
    0,
    Math.floor((contextWindow - reserve - fixed) / 4)
  ),
);
```

的限制。

需要更早的事实时，模型可以使用 `search_history` 和 `read_history`。

假设一个 Thread 包含 40 轮对话：

```mermaid
flowchart TD
    A["数据库：40 轮完整对话"] --> B["近期对话：第 33～40 轮"]
    A --> C["早期记录：第 1～32 轮"]
    C --> D["search_history / read_history"]
    D --> E["定位第 3 轮相关原文"]
    B --> F["当前模型上下文"]
    E --> F
```

用户问：“最开始我们决定使用哪一个 Azure Region？”

Agent 发现最近上下文没有这个事实，于是检索第 3 轮原始消息。

这是检索策略的教学示意，实际保留集合由源码按 Token、消息组和相关策略决定。

这种架构类似 RAG，但检索对象是原始聊天记录及相关工作记录，而不仅是知识库文档。

它的一个重要优点是：不会因为旧消息被移出上下文窗口，就必然无法追溯旧消息。

### 6.2 为什么不每次模型调用都重新裁剪？

Rakazo 使用 Append-Only（尽量只追加）的上下文策略。

源码：[runtime-context.ts#L787-L894](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runtime/context/runtime-context.ts#L787-L894)

关键函数：`prepareContext()`。

模型第一次调用：

```text
System + History + User
```

第二次：

```text
System + History + User + Tool Call + Result
```

第三次：

```text
System + History + User + Tool Call + Result
                       + Tool Call 2 + Result 2
```

只要可以保持已发送的前缀，Rakazo 会尽量复用它。

| 模型请求 | 可复用的历史前缀 | 新增内容 |
|---|---|---|
| 第一次 | 无 | System、History、User |
| 第二次 | System、History、User | Tool Call 1、Result 1 |
| 第三次 | System、History、User、Tool Call 1、Result 1 | Tool Call 2、Result 2 |

它有两个好处：

1. 提高模型 Provider 的 Prompt Cache 复用机会。
2. 避免修改早期消息导致后面的签名推理内容失效。

只有当 Token、图片数量等限制需要修正，或者重建有足够收益时，系统才会重建当前上下文。

### 6.3 网页操作任务如何控制截图和网页内容？

源码：[context-pruning.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runtime/context/context-pruning.ts)

```typescript
const DEFAULT_COMPUTER_SCREENSHOTS_TO_KEEP = 2;

const DEFAULT_PAGE_STATE_RESULTS_TO_KEEP = 3;
```

在上下文重建阶段，默认保留最近两张相关工具图片，以及最近三个符合条件的较大页面状态结果。

之前的页面截图和状态可以替换为简短说明。

这对使用浏览器完成几十步任务的 Agent 很重要：如果页面已经变化，旧截图通常没有继续占用大量 Token 的必要。

注意，这个裁剪发生在适当的上下文重建阶段，不是每次工具调用之后都立即覆盖此前已经发送给模型的历史。

---

## 七、历史 Compaction：如何压缩长期对话？

在这个版本，Rakazo 仍然保留了历史摘要机制。

但需要区分：

- **Runtime Context Pruning**：裁剪本次模型实际接收的上下文。
- **History Compaction**：调用模型生成长期历史摘要，并将摘要保存到数据库。

这是两个不同的机制。

### 7.1 Compaction 的触发条件

源码：[history-compaction.ts#L33-L119](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runtime/context/history-compaction.ts#L33-L119)

```typescript
export const COMPACTION_BATCH_SIZE = 50;

export const HISTORY_WINDOW_SIZE = 50;

export const LEGACY_HISTORY_WINDOW_SIZE = 200;
```

关键函数：

```typescript
export function shouldEnqueueCompaction(
  nextMessageSeq,
  historyCompactedUpToSeq,
  windowSize,
  batchSize,
) {
  const compactedUpTo = historyCompactedUpToSeq ?? -1;

  return nextMessageSeq - compactedUpTo - 1
    >= windowSize + batchSize;
}
```

计算方式是：

```text
尚未压缩的消息数
= nextMessageSeq - 已压缩游标 - 1
```

当尚未压缩的消息数量达到：

```text
50 + 50 = 100 条
```

就满足这个函数的批次触发条件。

不过，满足数量条件还不代表一定执行 Compaction。

在 [run-complete.ts#L487-L512](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runs/lifecycle/run-complete.ts#L487-L512) 中：

```typescript
if (
  (deps.contextStrategy ?? DEFAULT_CONTEXT_STRATEGY) === "current"
  &&
  shouldEnqueueCompaction(...)
) {
  await deps.jobs.enqueue(
    historyCompactJob(thread.id, run.userId)
  );
}
```

**所以当前 commit 默认 retrieval 策略下，正常 Run 完成时，不会仅仅因为达到 100 条消息就通过这条路径自动安排历史压缩。**

这是阅读不同版本 Rakazo 时尤其需要注意的地方。

### 7.2 Compaction 动态模拟

下面模拟已经启用上述批量 Compaction 路径的场景，并假设每批摘要都成功覆盖完整的 50 条消息。

原课程交互模拟器的计算公式：

```typescript
const compactedCount = Math.max(
  0,
  Math.floor((messageCount - 50) / 50) * 50,
);

const cursor = compactedCount
  ? compactedCount - 1
  : null;
```

这里假设消息从 seq=0 开始，后台压缩任务均已及时完成。

<form id="compaction" class="rakazo-panel" data-rakazo-calculator="compaction">
  <div class="rakazo-fields">
    <label>累计消息数量 / nextMessageSeq<input type="number" name="messages" min="0" value="100" required></label>
  </div>
  <div class="rakazo-grid rakazo-metrics">
    <div class="rakazo-card rakazo-metric">
      <strong id="compacted-label">已纳入摘要</strong>
      <output name="compacted" aria-labelledby="compacted-label">50</output>
    </div>
    <div class="rakazo-card rakazo-metric">
      <strong id="remaining-label">未压缩尾部消息</strong>
      <output name="remaining" aria-labelledby="remaining-label">50</output>
    </div>
    <div class="rakazo-card rakazo-metric">
      <strong id="compaction-cursor-label">historyCompactedUpToSeq</strong>
      <output name="cursor" aria-labelledby="compaction-cursor-label">49</output>
    </div>
    <div class="rakazo-card rakazo-metric">
      <strong id="compaction-batches-label">累计成功压缩批次</strong>
      <output name="batches" aria-labelledby="compaction-batches-label">1</output>
    </div>
  </div>
</form>

| 累计消息数量 / nextMessageSeq | 已纳入摘要 | 未压缩尾部消息 | historyCompactedUpToSeq | 累计成功压缩批次 |
|---:|---:|---:|---:|---:|
| 0 | 0 | 0 | NULL | 0 |
| 80 | 0 | 80 | NULL | 0 |
| 99 | 0 | 99 | NULL | 0 |
| 100 | 50 | 50 | 49 | 1 |
| 110 | 50 | 60 | 49 | 1 |
| 150 | 100 | 50 | 99 | 2 |
| 200 | 150 | 50 | 149 | 3 |
| 350 | 300 | 50 | 299 | 6 |

可以每次增加十条消息，验证上述触发条件。正常保留至少 50 条尾部消息，达到下一批的触发数量之后再压缩一批。

实际压缩可能因字符上限提前结束一个批次，也可能因为摘要失败而暂时不推进游标。

### 7.3 Compaction 使用哪个模型？

后台执行函数：

[history-compaction.ts#L225-L642](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runtime/context/history-compaction.ts#L225-L642)

```typescript
compactHistory()
```

它不是简单调用字符串压缩函数，而是启动一次专门的模型运行：

```typescript
deps.runtime.run({
  botId,
  threadId,

  runId: `compact:${threadId}:${fromSeqExclusive}`,

  usageOperationKind: "compaction",

  prompt,
  instructions: historyCompactionInstructions(),

  history: [],
  tools: [],
  model,

  allowSilentEmpty: true,
});
```

模型按照正常的模型解析机制或部署 fallback 选择，并不是固定使用某个廉价模型。

这次运行有几个特点：

- 不需要 Sandbox。
- 不需要 Computer Tools。
- 不带普通历史消息，待总结的内容已经放在 Prompt 中。
- 单独记录 Compaction 用量。
- 不生成正常的用户聊天回复。

### 7.4 压缩 Prompt 是什么样的？

源文件：

[history-compaction.prompt.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runtime/context/history-compaction.prompt.ts)

摘要指令要求模型保留：

- 重要事实；
- 用户偏好；
- 已经作出的决策；
- 尚未解决的问题；
- 每个事实的发言者或决策者。

默认摘要上限：

```typescript
MAX_COMPACTED_SUMMARY_CHARS = 20_000;
```

单批输入 Transcript 上限：

```typescript
MAX_TRANSCRIPT_CHARS = 40_000;
```

第二次 Compaction 不会简单再生成一个互相独立的摘要，而是把之前的摘要和新增消息一起交给模型，生成替代原摘要的新版本。

```mermaid
flowchart TD
    A["Message 0 - 49"] --> B["第一次摘要 S1"]
    B --> D["第二次模型摘要"]
    C["Message 50 - 99"] --> D
    D --> E["替代摘要 S2"]
    E --> G["第三次模型摘要"]
    F["Message 100 - 149"] --> G
    G --> H["替代摘要 S3"]
```

这叫滚动摘要，也可以称为递归式历史压缩。

### 7.5 如何保证摘要不会覆盖错误的历史？

保存摘要时，Rakazo 采用条件更新：

```typescript
await deps.prisma.thread.updateMany({
  where: {
    id: threadId,
    historyCompactedUpToSeq: previousCursor,
    historyCompactionGeneration: previousGeneration,
  },
  data: {
    historyCompactedUpToSeq: lastSeq,
    historyCompactionSummary: summary,
    historyCompactionRetryAfterSeq: null,
  },
});
```

这与第四课 Computer Lifecycle 中学习过的 CAS 思想完全一致。

如果另外一个 Worker 已经生成了更新的摘要，或者用户在摘要过程中清空聊天，旧结果不能直接覆盖新的状态。

另外：

- 空摘要会被拒绝。
- 不合理的过短摘要会被拒绝。
- 超过大小限制的摘要不会推进游标。
- 消息序列存在缺口时，会避免使用不完整的摘要路径。

**Compaction 本身不会删除原始 Message。**

原始消息的删除由清空会话、数据删除或者另外的历史保留策略处理。源码中的 `CHAT_HISTORY_RETENTION_DAYS` 默认未设置时长期保留，但部署者可以配置期限。

---

## 八、历史检索系统：search_history 和 read_history

这部分是默认 retrieval 策略能够可靠工作的关键。

### 8.1 两种工具的区别

| 工具 | 职责 |
|---|---|
| `search_history` | 根据关键词定位以前的消息 |
| `read_history` | 根据消息 ID 读取原文、周边消息与相关工作记录 |

源码入口：

[run-tools-memory.ts#L82-L172](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runs/tools/run-tools-memory.ts#L82-L172)

实际数据库检索：

[packages/db/src/history/history-retrieval.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/db/src/history/history-retrieval.ts)

假设你半年前告诉 Agent：

```text
Soarank 的测试环境部署在 k3s，
生产数据库采用 PostgreSQL。
```

现在你询问：

```text
当时 Soarank 的测试环境使用的是什么？
```

如果最近上下文没有这个事实，模型可以发起：

```json
{
  "query": "Soarank",
  "limit": 5,
  "scope": "this_chat"
}
```

这是 `search_history` 的参数示例。

得到命中的历史消息 ID 后，再使用 `read_history` 补充原文和周围上下文。

### 8.2 历史检索是否需要向量数据库？

源代码显示，原始聊天历史检索主要采用 PostgreSQL 的文本检索机制。

未加密消息可以使用：

```sql
to_tsvector('simple', searchable_text)
@@
plainto_tsquery('simple', query)
```

加密消息则可以使用盲索引（Blind Index）生成的 `searchTokens` 来匹配，然后在授权读取过程中解密实际消息。

对应源码：

[history-retrieval.ts#L239-L264](https://github.com/elie222/rakazo/blob/74b5350a/packages/db/src/history/history-retrieval.ts#L239-L264)

这意味着：

**Rakazo 的原始聊天检索不要求部署 Milvus、Qdrant 或 pgvector。**

### 8.3 实际调用时序图

```mermaid
sequenceDiagram
    participant L as LLM
    participant P as Pi Agent
    participant T as History Tool
    participant DB as PostgreSQL

    L->>P: search_history(query)
    P->>T: Tool Call
    T->>T: 检查 Space、Bot、Thread 权限
    T->>DB: 全文检索或加密索引匹配
    DB-->>T: 命中消息及标识
    T-->>P: 搜索结果
    P->>L: Tool Result
    L->>P: read_history(messageId)
    P->>T: 读取原始消息
    T->>DB: 查询消息和周边内容
    DB-->>T: 原文
    T-->>P: 有限长度的结果
    P->>L: 原始历史证据
    L-->>P: 根据历史回答
```

此外，历史工具会限制跨聊天读取的权限，也会根据返回大小进行分页、裁剪和敏感信息处理。

普通用户直接发起且符合权限条件的任务，可以在自己的其他聊天中查找信息；来自外部消息渠道或不可信输入的任务，不会天然获得相同的读取权限。

这对于共享 Agent SaaS 的多租户安全尤其重要。

---

## 九、长期记忆 MEMORY.md

接下来我们学习真正的 Memory 系统。

### 9.1 MEMORY.md 是 Sandbox 中的文件吗？

**不是。Rakazo 的原生 Memory 使用 Markdown 文档格式，但默认由 PostgreSQL 持久化。**

源码：

[packages/memory/src/index.ts#L23-L179](https://github.com/elie222/rakazo/blob/74b5350a/packages/memory/src/index.ts#L23-L179)

核心类：

```typescript
export class MarkdownMemoryStore
  implements MemoryStore
```

虽然名字叫 `MarkdownMemoryStore`，且文档路径叫 `MEMORY.md`，它内部真正调用的是：

```typescript
this.prisma.memoryDocument.findMany(...)
```

以及：

```typescript
this.prisma.memoryDocument.update(...)
```

这意味着即使 Boat 未启动，或者原 Sandbox 已经删除，Agent 一样可以读取长期记忆。

### 9.2 Memory 数据库模型

源码：[schema.prisma#L2397-L2464](https://github.com/elie222/rakazo/blob/74b5350a/packages/db/prisma/schema.prisma#L2397-L2464)

```prisma
model MemoryDocument {
  id        String
  spaceId   String
  userId    String
  botId     String?
  scope     String
  path      String
  content   String
  revision  Int      @default(1)
  createdAt DateTime
  updatedAt DateTime
}
```

另外还有：

```prisma
model MemoryRevision {
  id             String
  documentId     String
  revision       Int
  content        String
  sourceRunId    String?
  sourceThreadId String?
}
```

两者关系：

```mermaid
flowchart TD
    A["MemoryDocument<br/>MEMORY.md — Revision 3<br/>当前生效的记忆内容"]
    A --> B["MemoryRevision 1"]
    A --> C["MemoryRevision 2"]
    A --> D["MemoryRevision 3"]
```

`MemoryDocument` 保存当前内容。

`MemoryRevision` 保存每次提交后的版本，以及产生该记忆的 Run 和 Thread 来源。

### 9.3 三种 Native Memory 范围

```mermaid
flowchart TD
    subgraph A["Space A"]
        S["Shared Memory<br/>Space 内的共享事实"]
        BA["Bot A<br/>独立 Bot Memory"]
        BB["Bot B<br/>独立 Bot Memory"]
        M["Member Memory<br/>特定成员与私有 Bot"]
        S --> BA
        S --> BB
    end
    subgraph B["Space B"]
        X["独立的记忆访问边界"]
    end
```

Space B 不能直接读取 Space A 的记忆。

内部 scope 主要包括：

| Scope | 含义 |
|---|---|
| `bot` | 当前 Bot 自己的持久化记忆 |
| `user` | 当前 Space 的共享记忆 |
| `member` | 特定成员与私有 Bot 的专属记忆 |

其中 Member Memory 使用独立的 `member_memory_documents` 和 `member_memory_revisions` 表。

这里不要被 `scope: "user"` 的名字误导。在 Native Memory 的这个读取路径中，它对应的是 Space 共享记忆。

---

## 十、Agent 是怎么自动记住用户信息的？

### 10.1 核心工具 remember

源文件：

[run-tools-memory.ts#L295-L400](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runs/tools/run-tools-memory.ts#L295-L400)

关键函数：

```typescript
memoryTools.remember()
```

例如，你告诉 Agent：

```text
记住，我的云服务主要使用 Azure，
后端优先使用 Python 和 FastAPI。
```

在工具可用和权限允许的情况下，模型可以主动调用 `remember`。

这个 commit 的 [System Prompt 指令](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runs/assembly/run-instructions.prompt.ts#L538-L543) 会指导模型在回答前保存新出现或发生变化的长期事实，而不是只有用户说出“记住”两个字才允许记录。

也就是说，它由模型识别值得保存的内容，再通过受控工具写入数据库，而不是默认将每一条用户消息无条件加入 Memory。

### 10.2 remember 执行过程

```mermaid
flowchart TD
    A["LLM 判断需要长期记住"] --> B["调用 remember"]
    B --> C["校验参数和权限"]
    C --> D["检查密码等敏感值"]
    D --> E["确定 Memory Scope"]
    E --> F["读取现有 MEMORY.md"]
    F --> G["editMemory 合并或更新"]
    G --> H["commit 检查 expectedRevision"]
    H --> I{"版本一致?"}
    I -->|否| J["重新读取并有限重试"]
    J --> F
    I -->|是| K["更新 MemoryDocument"]
    K --> L["新增 MemoryRevision"]
    L --> M["返回 Tool Result"]
```

### 10.3 为什么 Memory 不能总是 Append？

假设用户第一次告诉 Agent：

```text
公司主要使用 AWS。
```

过了一个月，用户又告诉 Agent：

```text
我们已经从 AWS 全部迁移到 Azure。
```

如果只是不断追加，会产生互相矛盾的记忆。

**简单追加（存在矛盾）：**

```markdown
# MEMORY.md

- 公司主要使用 AWS。
- 公司主要使用 Azure。
```

可能无法确定哪个事实仍有效。

**更新记忆（保留当前有效事实）：**

```markdown
# MEMORY.md

- 公司已从 AWS 迁移到 Azure，当前主要使用 Azure。
```

历史版本仍保存在 MemoryRevision 中。

Rakazo 通过 `editMemory()` 支持增加、更新和删除记忆条目，而不是要求模型无限追加内容。

### 10.4 并发修改与版本控制

假设两个 Run 同时修改 Memory：

```text
Bot Memory 当前 Revision = 5

Run A：增加一个用户偏好
Run B：更新一个项目事实
```

`MarkdownMemoryStore.commit()` 会读取现有版本，并检查：

```typescript
if (request.expectedRevision !== undefined) {
  const live = existing?.revision ?? 0;

  if (live !== request.expectedRevision) {
    throw new MemoryRevisionConflictError();
  }
}
```

更新内容时：

```typescript
data: {
  content: request.content,
  revision: existing.revision + 1
}
```

并在同一个 Serializable 事务中新增历史版本。

如果版本冲突，`remember()` 可以重新读取并再次应用编辑，最多尝试三次。

这让不同 Run 可以修改长期记忆，而不必让整个 Bot 永久绑定在单一 Worker 进程中。

---

## 十一、长期记忆怎么加载到模型上下文中？

### 11.1 Memory 有大小限制吗？

有，而且分为保存上限和注入上限。

| 限制项 | 默认值 |
|---|---:|
| Memory Document 默认保存额度 | 16,000 字符 / 文档 |
| 每个索引的目标注入窗口 | 4,000 字符 / MEMORY.md |
| 整体默认 Memory Prompt 上限 | 32 KiB（UTF-8 字节） |
| 单次原生记忆检索 | 最多返回 5 条匹配结果 |

源码：

- [bot-memory-limit.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/core/src/node/bot-memory-limit.ts)
- [memory-context.prompt.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/memory/memory-context.prompt.ts)
- [memory-query.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/memory/memory-query.ts)

注意这些数量主要是字符和字节限制，而不是 Token 数。

已有自托管部署还可以使用 `RAKAZO_BOT_MEMORY_MAX_KB` 覆盖默认文档额度和注入窗口。

### 11.2 记忆选择算法

读取记忆的入口：

```typescript
loadAgentMemory()
```

实际 Prompt 生成：

```typescript
buildAgentMemoryPrompt()
```

选取相关条目：

```typescript
selectMemoryLines()
```

其选择逻辑包括：

1. 优先保留开头的基础资料。
2. 保留人工编写、未加保存日期标记的内容，仍受整体预算约束。
3. 根据当前请求的关键词匹配其他记忆。
4. 罕见、区分度高的关键词获得更高权重。
5. 相同匹配得分时倾向较新的条目。

例如 Bot 积累了下面这些用户记忆：

| Memory 条目 | Soarank 任务 | FizzRead 任务 | 技术选型任务 |
|---|:---:|:---:|:---:|
| 用户的两个项目是 Soarank 和 FizzRead。 | ✓ | ✓ | ✓ |
| Soarank 使用 Vue、FastAPI、PostgreSQL。 | ✓ | — | ✓ |
| FizzRead 提供书籍摘要与音频内容。 | — | ✓ | — |
| Soarank 的 AI Visibility 是核心业务指标。 | ✓ | — | — |
| FizzRead 支持中文、英文、韩语、日语。 | — | ✓ | — |
| 用户后端偏好 Python 和 FastAPI。 | — | — | ✓ |

第一条是基础资料，后续条目根据本轮任务的相关性选入，未选中的条目仍保存在记忆中。

本表用实际项目背景演示选择效果；实际算法基于文本匹配、排序和预算，未使用这些人工标签。

### 11.3 记忆过期和归档

Rakazo 还有一个特殊文件名：

```text
ARCHIVE.md
```

源码：

- [memory-expiry.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/memory/memory-expiry.ts)
- [memory-context.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/memory/memory-context.ts)

例如今天告诉 Agent：

```text
我出差到 2027 年 1 月 5 日，
这段时间不安排线下会议。
```

可能保存成带时间标记的记忆：

```text
出差期间不安排线下会议。
(saved 2026-12-30, ends 2027-01-05)
```

实际有效日期由用户时区等逻辑处理。

到期后，`loadAgentMemory()` 会将已结束的条目移入 `ARCHIVE.md`，从日常 Prompt 中排除。

源码的操作顺序是：

1. 先提交 Archive。
2. 再从当前 Memory 文档移除已结束条目。

这样即使中途发生故障，也尽量避免丢失原来的记录。

如果用户问“我上一次出差是什么时候？”，Agent 可以调用：

```json
{
  "past": true
}
```

通过 `recall_memory` 单独读取已归档的记忆。

---

## 十二、recall_memory：长期记忆的主动检索

`MEMORY.md` 仅有一部分被注入当前 Prompt，那么其他记忆如何找回来？

核心工具：

```typescript
recall_memory()
```

源码：[run-tools-memory.ts#L461-L512](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runs/tools/run-tools-memory.ts#L461-L512)

### 12.1 检索流程

```mermaid
flowchart TD
    A["LLM 调用 recall_memory"] --> B["读取当前授权 Memory 文档"]
    B --> C["关键词检索"]
    B --> D{"配置了 Embedding?"}
    D -->|是| E["语义相似度计算"]
    D -->|否| F["仅使用关键词结果"]
    C --> G["匹配结果融合排序"]
    E --> G
    F --> G
    G --> H["最多选出 5 条原生记忆"]
    H --> I{"配置外部 Provider?"}
    I -->|是| J["调用 Provider recall"]
    I -->|否| K["返回原生结果"]
    J --> L["合并本地与外部结果"]
```

### 12.2 关键词检索如何实现？

源码：[memory-query.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/memory/memory-query.ts)

使用的关键函数：

```typescript
memoryQueryTokens()
rankedMatches()
searchMemoryNotes()
```

其中 `memoryQueryTokens()` 对中文、日文的 CJK 字符进行了特殊处理，使用相邻字符组成的 bigram。

例如：

```text
数据库迁移
```

可以得到类似：

```text
数据、据库、库迁、迁移
```

在匹配排序时，罕见词比常见词具有更大权重。

所以项目名称、特殊代码、产品名称等通常可以帮助精确检索。

### 12.3 Embedding 如何工作？

这是可选功能，不是必须组件。

可以配置：

```env
RAKAZO_EMBEDDING_MODEL=text-embedding-3-large
RAKAZO_EMBEDDING_BASE_URL=https://api.openai.com/v1
RAKAZO_EMBEDDING_API_KEY=...
```

源码：

[providers/model/openai-compatible/memory-embeddings.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/providers/model/openai-compatible/memory-embeddings.ts)

在当前实现中：

1. 读取有权限访问的 Memory 文档。
2. 将文档按行转为候选事实。
3. 获得候选事实和查询的向量。
4. 计算语义相似度。
5. 使用排名融合结合关键词结果与语义结果。
6. 缓存未变化文本的向量，减少重复 Embedding 请求。

Rakazo 使用的是有界 Markdown 记忆候选集合，不要求额外部署一个持久化向量数据库。

这与在 FizzRead 或 Soarank 中可能使用的大规模知识库 RAG 方案有所不同。

### 12.4 三种存储与检索机制的对比

| 机制 | 搜索内容 | 搜索方式 |
|---|---|---|
| `search_history` | 原始历史消息 | PostgreSQL 文本检索或盲索引 |
| `recall_memory` | 本地长期记忆条目 | 关键词 + 可选 Embedding |
| 外部 Memory Provider | 外部语义记忆 | Provider 自身的检索能力 |

因此，若自己实现一个类似 Rakazo 的系统，第一版甚至不需要向量数据库，就能提供可用的长期记忆和历史检索能力。

---

## 十三、Live Memory：Agent 执行到一半时补充记忆

这是一个容易被忽略的高级机制。

假设用户告诉 Agent：

```text
帮我检查 Soarank 的生产环境。
```

在初次 Prompt 中，模型可能没有加载某条具体的数据库配置记忆。

等调用工具得到数据库服务信息之后，系统可能发现另一条此前未注入的 Memory 与当前任务相关。

源文件：

[native-live-memory.ts#L201-L313](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/memory/native-live-memory.ts#L201-L313)

关键函数：

```typescript
nativeLiveMemory()
```

它可以在符合条件的 Run 中观察工具执行结果，根据新出现的信息与初始任务判断是否应该补充遗漏的长期记忆。

1. 模型收到本轮任务与已选记忆。
2. 模型调用工具检查生产服务。
3. 工具返回新的项目或环境信息。
4. Live Memory 发现相关且尚未注入的记忆。
5. 将提示追加到新的 Tool Result。
6. 模型获得额外背景，继续执行。

```mermaid
sequenceDiagram
    participant P as Pi Agent
    participant L as LLM
    participant T as Tool
    participant N as Native Live Memory

    P->>L: 当前任务和已选记忆
    L-->>P: 请求检查生产服务
    P->>T: 执行工具
    T-->>P: 新的项目或环境信息
    P->>N: 检查遗漏的相关记忆
    N-->>P: 返回补充提示（如有）
    P->>P: 将提示追加到最新 Tool Result
    P->>L: 工具结果与额外背景
    L-->>P: 继续执行
```

实际注入位置：

[pi-runtime-turn.ts#L540](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runtime/pi/pi-runtime-turn.ts#L540)

```typescript
const note = live.take();

if (last && note) {
  last.content = [
    ...last.content,
    { type: "text", text: note },
  ];
}
```

它将记忆追加到最新工具结果，而不是回头修改之前发送给模型的历史。

默认 Native Live Memory 最多进行三次这样的注入，并不是每个工具结果都一定追加记忆。

在符合配置和能力条件时，也可以使用一个辅助 Decision Model 来判断相关性。

---

## 十四、外部 Memory Provider

Rakazo 自带 MemoryStore，同时提供独立的 Semantic Memory Provider 接口。

源码：

[packages/adapter-kit/src/memory/semantic-memory-provider.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapter-kit/src/memory/semantic-memory-provider.ts)

核心能力包括：

```text
save
recall
forget
reflect
purgeHistory
retainConversation
live
```

部分能力是可选的，并非所有 Provider 都实现全部接口。

该 commit 已注册六种 Provider：

| Provider | 主要定位 |
|---|---|
| Supermemory | 外部语义记忆保存与召回 |
| Serenity | 支持召回及按配置写入 |
| Honcho | 用户、Bot 等实体的长期知识 |
| Hindsight | 事实提取、对话学习及记忆反思 |
| Mnemoverse | 按 Bot 或共享域组织的语义记忆 |
| Caura | 按 Agent 身份组织的外部记忆 |

源码：[memory-providers.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/memory/memory-providers.ts)

### 14.1 如果接入 Hindsight 会怎样？

Rakazo 可以在本地 Markdown Memory 之外，开启对话学习。

```mermaid
sequenceDiagram
    participant R as Run Engine
    participant DB as PostgreSQL
    participant H as Hindsight
    participant M as 下次 Run

    R->>DB: 提交最终回复
    R->>H: 提交符合条件的对话内容
    H->>H: 提取事实与关系
    Note over H: 建立外部长期知识
    M->>H: 根据当前请求 recall
    H-->>M: 相关语义记忆
    M->>M: 加入本次上下文
```

需要注意，自动学习不是对每一类 Run 都无条件开启：

- 需要对应 Provider 支持。
- 需要用户配置允许。
- 需要满足会话与权限条件。
- 对话摘录有大小限制。
- 默认不会把所有原始工具结果、凭据或附件都提交给外部记忆服务。

官方详细说明：[docs/memory.md](https://github.com/elie222/rakazo/blob/74b5350a/docs/memory.md)。

### 14.2 Native Memory 与外部 Memory 如何选择？

| 场景 | 推荐方案 |
|---|---|
| 用户偏好和基本事实 | Native Memory |
| 精确查找之前某次讨论 | 原始历史检索 |
| 用户长期知识关系和大量事实 | 可选 Semantic Memory |
| 多租户 SaaS 初期 | 优先 Native Memory + 历史检索 |
| 大规模深层语义知识需求 | 再考虑 Hindsight 等 Provider |

没有必要第一天就将所有聊天、工具结果和用户文件全量向量化。

---

## 十五、Pi Session 到底如何管理？

回到第三课的 Agent Runtime。

源文件：[pi-runtime.ts#L653](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runtime/pi/pi-runtime.ts#L653)。

Rakazo 创建 Pi Agent 时：

```typescript
agent = new Agent({
  sessionId: conversationSessionId(
    request.threadId,
    request.botId,
  ),

  initialState: {
    systemPrompt,
    model: activeStreamTarget.model,
    thinkingLevel,
    tools,
    messages: history,
  },
});
```

虽然使用与 Thread、Bot 关联的会话标识，但是 Agent 运行对象及其上下文可以为 Run 重新构建。

它不要求一个 Agent 进程从用户注册开始一直运行到用户注销。

运行流程分为：

1. 从 PostgreSQL 加载长期历史。
2. 加载 Native Memory。
3. 根据能力和配置加载外部记忆。
4. 组装模型上下文。
5. 创建 Pi Agent 执行任务。
6. 将回复和相关运行状态持久化。
7. 后续 Run 再次按需重建。

此外，还有一个可选的：

```env
PI_SESSION_RECORDING=true
```

它会记录 Pi JSONL Session 文件。

源码：[pi-session.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runtime/pi/pi-session.ts)。

该记录功能默认关闭，每个 Bot 默认保留最多 100 个文件、最长 30 天。文件位于 `DATA_DIR/pi-sessions/` 下按用户和 Bot 区分的目录中。

这些文件主要适合调试和检查运行轨迹，不应与 Rakazo 的原生长期记忆数据库混为一谈，而且源码明确指出这些记录未加密，生产多租户环境需要谨慎开启。

---

## 十六、与 Hermes 的上下文设计有什么区别？

结合之前遇到的 Hermes 上下文不断增长的问题，可以这样理解 Rakazo：

| 维度 | Rakazo 此 commit 的设计 |
|---|---|
| Agent 进程 | 按 Run 在服务中创建和执行 |
| 聊天记录 | 独立保存在 PostgreSQL |
| 历史窗口 | 有界、按策略选择 |
| 较早历史 | 可通过工具主动检索 |
| 长期偏好 | Native Memory 文档 |
| 语义知识 | 可选外部 Provider |
| 单个 Run 上下文膨胀 | Token Budget、工具结果裁剪及重建 |
| Computer 文件 | 独立 HomeStore |
| Prompt Cache | 尽量维持模型输入的稳定前缀 |

Rakazo 的主要思路并不是让模型永远记住完整的所有聊天历史，而是让它在需要时能够**重新取得相应的信息**。

这就是上下文工程的核心思想之一。

当然，这不能说明 Rakazo 一定比所有版本的 Hermes 更准确或更便宜。检索可能遗漏事实，摘要可能损失细节，额外检索也可能增加模型调用。需要针对实际任务进行评测。

Rakazo 仓库还提供了相关上下文策略评测说明：

- [Context and Evals Tasks](https://github.com/elie222/rakazo/blob/74b5350a/docs/context-and-evals-tasks.md)
- [History Retrieval Findings](https://github.com/elie222/rakazo/blob/74b5350a/docs/evals/history-findings.md)

---

## 十七、动手实验

### 实验一：验证 Context 策略

继续使用前四课的仓库：

```bash
git checkout 74b5350a
```

然后搜索关键代码：

```bash
rg -n \
'DEFAULT_CONTEXT_STRATEGY|selectContext|prepareContext|rebuildPaysOff' \
packages
```

运行原有上下文测试：

```bash
pnpm exec vitest run \
  packages/adapters/src/runtime/context/context-selection.test.ts \
  packages/adapters/src/runtime/context/runtime-context-append-only.test.ts
```

重点阅读以下实际存在的测试：

```text
accounts for instructions, tools, images and output reserve
```

```text
rebuilds once the run outgrows the model,
then appends again
```

```text
rebuilds at the model's image limit
and keeps the two latest screenshots
```

学习目的：理解运行过程中为什么有时保持历史不动，有时必须重建。

### 实验二：观察原始聊天和压缩游标

在 Beekeeper Studio 或 psql 中执行：

```sql
SELECT
    id,
    "botId",
    "nextMessageSeq",
    "historyCompactedUpToSeq",
    "historyCompactionGeneration",
    LENGTH("historyCompactionSummary")
        AS stored_summary_length,
    "historyCompactionRetryAfterSeq"
FROM threads;
```

查看历史消息：

```sql
SELECT
    id,
    seq,
    role,
    "runId",
    "createdAt",
    "toolHistory" IS NOT NULL AS has_tool_history
FROM messages
WHERE "threadId" = '你的-thread-id'
ORDER BY seq;
```

观察：

- 连续增加消息时 `nextMessageSeq` 如何变化。
- 原始 Message 是否持续保留。
- 有效 Compaction 发生后，游标是否推进。

注意默认 retrieval 策略不一定生成 Compaction Summary，不能仅凭游标为空就认为上下文管理失效。

### 实验三：验证 Compaction

```bash
pnpm exec vitest run \
  packages/adapters/src/runtime/context/history-compaction.test.ts
```

建议单独执行：

```bash
pnpm exec vitest run \
  packages/adapters/src/runtime/context/history-compaction.test.ts \
  -t 'uses the summary and every contiguous message'
```

再研究这个测试：

```text
keeps the full fallback window
when the visible history starts after the cursor
```

理解为什么即使已有摘要，系统发现消息存在缺口时仍然需要回退。

### 实验四：测试 Memory 持久化

向 Bot 发送：

```text
请记住：我的测试项目名称是
rakazo-lesson5，后端使用 FastAPI，
默认部署区域是 eastus2。
```

然后执行 SQL：

```sql
SELECT
    id,
    "spaceId",
    "botId",
    scope,
    path,
    revision,
    "updatedAt"
FROM memory_documents
ORDER BY "updatedAt" DESC;
```

查看 Memory 版本：

```sql
SELECT
    "documentId",
    revision,
    "sourceRunId",
    "sourceThreadId",
    "createdAt"
FROM memory_revisions
ORDER BY "createdAt" DESC;
```

再告诉 Bot：

```text
修改之前的记忆，rakazo-lesson5
现在使用 westus3，而不是 eastus2。
```

检查 `revision` 是否增加，以及当前 Memory 是否避免保留两个冲突的活跃事实。

如果部署启用了内容加密，SQL 直接读取 `content` 或摘要字段不会得到普通明文。建议使用应用内的 Memory 页面观察实际内容。

### 实验五：验证原生 Memory 检索与过期

运行：

```bash
pnpm exec vitest run \
  packages/adapters/src/memory/memory-context.test.ts \
  packages/adapters/src/memory/memory-query.test.ts \
  packages/adapters/src/runs/tools/run-tools-memory.test.ts
```

建议重点关注：

| 测试关键词 | 实验目的 |
|---|---|
| `loads bot and user memory` | Bot 与共享记忆读取 |
| `moves entries whose end date has passed` | 记忆过期归档 |
| `combines meaning and exact matches` | 语义与关键词融合 |
| `falls back to keyword results` | Embedding 服务失败时回退 |
| `recalls current notes from the authorized member` | 私有记忆权限隔离 |

### 实验六：验证 Sandbox 休眠不影响长期记忆

1. 让 Bot 保存一个用户偏好。
2. 等待第四课中的 Boat Computer 休眠。
3. 发送一个只需要模型回答的请求，询问刚才保存的偏好。
4. 检查 Computer 是否仍然处于 `suspended`。
5. 检查 Agent 是否可以正确回答。

这个实验可以直接验证：

**Agent 的长期记忆和远程 Computer 是解耦的。**

---

## 十八、如果你自己实现一个类似 Rakazo 的 Memory 系统

你之前更倾向于后端使用 Python/FastAPI，前端和 App 使用 TypeScript。

如果用 Python 来实现这一部分，建议第一版只实现这些模块：

```text
backend/
├── conversations/
│   ├── messages.py
│   ├── history.py
│   ├── retrieval.py
│   └── compaction.py
├── memory/
│   ├── store.py
│   ├── revisions.py
│   ├── selector.py
│   ├── recall.py
│   └── embeddings.py
├── agent/
│   ├── context_builder.py
│   ├── context_budget.py
│   ├── context_pruning.py
│   └── runtime.py
└── tools/
    ├── history_tools.py
    └── memory_tools.py
```

对应的核心接口可以简化为：

```python
class MemoryStore(Protocol):
    async def read(self, scope, owner_id):
        ...

    async def commit(
        self,
        scope,
        owner_id,
        content,
        expected_revision,
    ):
        ...

    async def search(self, scope, query):
        ...
```

首先实现：

- PostgreSQL 原始聊天记录；
- 历史关键词检索；
- Markdown Memory Document；
- 乐观并发版本控制；
- Context Token Budget；
- `remember`、`recall_memory` 工具。

后续再接入向量模型、Hindsight、历史导航快照以及更复杂的 Prompt Cache 策略。

这样既能保留 Rakazo 最重要的上下文管理思想，又不需要从第一天就引入大量基础设施。

这部分是根据你的技术栈给出的实现建议，并非 Rakazo 原生 Python 实现。

---

## 十九、本节课测试题

建议先自己完成以下七道题，再查看后面的参考答案。

### 1. Rakazo 的 MEMORY.md 默认实际存储在哪里？

- A. Boat 沙箱内
- B. PostgreSQL
- C. 必须使用向量数据库

### 2. Commit 74b5350a 的默认 Context Strategy 是什么？

- A. current
- B. snapshots
- C. retrieval

### 3. 历史 Compaction 完成后，原始消息一定会被删除吗？

- A. 不会，原文保留与摘要生成是不同机制
- B. 会
- C. 只删除用户消息

### 4. 如果用户询问一年前具体讨论过什么，最适合使用哪个工具？

- A. remember
- B. search_history / read_history
- C. shell

### 5. 为什么 MemoryDocument 需要 revision？

- A. 记录模型版本
- B. 判断消息是否过长
- C. 避免并发修改造成更新丢失

### 6. 为什么不在每次模型调用前都重新裁剪所有历史？

- A. 尽量保持缓存前缀以及有效的签名推理上下文
- B. 模型不支持裁剪
- C. 因为数据库不能重新读取

### 7. Boat 已休眠，Agent 能否读取用户长期记忆？

- A. 不能
- B. 可以，不依赖 Boat 沙箱运行
- C. 只能读取截图

### 参考答案与解析

| 题号 | 答案 | 解析 |
|---|---|---|
| 1 | B | MarkdownMemoryStore 使用数据库 MemoryDocument 持久化 Markdown 内容。 |
| 2 | C | DEFAULT_CONTEXT_STRATEGY 在 agent-runtime.ts 中定义为 retrieval。 |
| 3 | A | Compaction 提交摘要与游标，删除历史是另外的保留或清理机制。 |
| 4 | B | 历史工具可以定位和读取实际消息，区别于已提炼的长期记忆。 |
| 5 | C | expectedRevision、事务与冲突重试共同保护长期记忆。 |
| 6 | A | 这是 Append-Only 上下文策略的核心目的。 |
| 7 | B | 长期记忆存储在独立数据库或 Memory Provider 中。 |

---

## 二十、本课总结与下一课

到目前为止，我们已经学习了 Rakazo 的五大核心系统。

| 课程 | 内容 |
|---|---|
| 第一课 | 整体架构 |
| 第二课 | Run Engine 与任务生命周期 |
| 第三课 | Pi Agent Loop 与工具调用 |
| 第四课 | Sandbox、计算机与文件持久化 |
| 第五课 | 上下文工程与长期记忆 |

**第六课：Routine、定时任务、后台调度与主动 Agent**

下一课继续基于 Rakazo commit `74b5350a`，详细讲解 Routine 定时任务、Cron 调度、Graphile Worker、后台 Run、主动消息、失败重试和沙箱按需唤醒的实际源码流程，提供数据库状态变化、时序图和动手实验。

第六课会重点解决之前研究 Hermes 与 Boat 时提出的一个问题：

**如果 Sandbox 已经休眠，AI Agent 如何在没有用户发送消息的情况下，自行在指定时间启动任务、唤醒计算机并主动汇报结果？**

这也是通用聊天机器人与真正的长期工作型 Agent 之间一个很重要的区别。

> **本课说明：**本课内容基于前文对固定 commit `74b5350a` 的实际源码、数据库模型、官方文档和现有测试文件的分析。为方便学习，部分源码和时序图进行了简化，模拟示例使用教学数据。课程实验尚未实际运行仓库测试或调用真实模型，因此实验部分是供你在本地验证的预期行为。
