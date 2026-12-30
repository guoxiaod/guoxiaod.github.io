---
title: "第 4 课：Sandbox 生命周期、Boat、租约与文件持久化"
layout: default
permalink: /rakazo/04-sandbox.html
---

# 第 4 课：Sandbox 生命周期、Boat、租约与文件持久化

[上一篇：第 3 课](/rakazo/03-pi-agent.html) | [课程目录](/rakazo/) | [下一篇：第 5 课](/rakazo/05-context-memory.html)

> 源码版本：[74b5350a](https://github.com/elie222/rakazo/tree/74b5350a1f6db16e5d8b495fa7d510e21c377929)。建议学习时间：90–120 分钟。以下流程图和代码摘录为教学简化，省略部分权限、计费、取消与异常分支；实验请在独立测试环境中进行。

本节课继续使用前两课固定的 Rakazo GitHub 版本：

- [Rakazo GitHub 源码](https://github.com/elie222/rakazo/tree/74b5350a)
- [Computer Runtime 官方架构文档](https://github.com/elie222/rakazo/blob/74b5350a/docs/computer-runtime.md)
- [Storage and Encryption 文档](https://github.com/elie222/rakazo/blob/74b5350a/docs/self-host-storage.md)

第三课我们学习了 Pi Agent Loop，以及模型如何通过 Tool Calling 执行工具。

第四课，我们要进一步搞清楚：**这些工具依赖的远程计算机是怎样创建、运行、休眠、恢复的，以及 Rakazo 如何保证用户数据不随着沙箱消失。**

这也是 Rakazo 能够作为多租户 Agent SaaS 平台运行，而不必为每个用户长期维持一个 Agent 进程的重要原因。

## 一、本节课的学习目标

- [ ] 理解 Computer 与 Sandbox 的区别
- [ ] 掌握 Computer 状态机
- [ ] 理解 Boat 创建、归档和恢复流程
- [ ] 理解空闲检测及自动休眠
- [ ] 理解文件持久化与对象存储
- [ ] 掌握数据库租约及并发控制
- [ ] 通过测试和数据库观察验证源码

---

## 二、首先建立整体架构认识

Rakazo 并不是将整个 Agent 部署到 Boat 沙箱里面。

它将 **Agent Runtime 和 Computer Runtime 分离**。

```mermaid
flowchart TD
    U["用户 / Web / App"] --> R
    subgraph API["Rakazo API / Worker"]
        direction TB
        R["Run Engine"] --> P["Pi Agent Loop<br/>模型调用、上下文、Tool Calling"]
        P --> L["Computer Lifecycle / SandboxProvider"]
    end
    L -->|"SDK / 远程 API"| C
    subgraph C["Computer Runtime"]
        direction TB
        B["Boat / Docker / E2B"]
        B --> T["Shell / 文件 / Chromium / 桌面"]
    end
    C <-->|"工作区导出、导入"| H
    subgraph H["AgentHomeStore"]
        direction TB
        ST["本地持久化磁盘 / S3 / Azure Blob"]
    end
```

这里有四个需要区分的概念。

| 概念 | 职责 | 生命周期 |
|---|---|---|
| Run | 一次 Agent 任务 | 随任务启动和结束 |
| Computer | Rakazo 管理的逻辑计算机 | 长期存在 |
| Sandbox | Provider 提供的实际计算实例 | 可创建、归档、恢复、替换 |
| Home | 用户文件和工作环境 | 跨 Sandbox 持久化 |

例如，一个用户使用 Rakazo 三个月，期间可能：

- 执行了 500 个 Run；
- 一直使用同一个逻辑 Computer；
- 多次休眠和恢复 Boat Sandbox；
- 更换过实际的 Sandbox 实例；
- 始终保留自己的 Home 文件（以成功持久化的版本为准）。

**Agent Session、Computer、Sandbox 并不是一一绑定且永久运行的三个进程。**

这种解耦是整个设计最重要的基础。

---

## 三、Computer 数据库模型

### 3.1 阅读源码

文件：[packages/db/prisma/schema.prisma#L2534-L2619](https://github.com/elie222/rakazo/blob/74b5350a/packages/db/prisma/schema.prisma#L2534-L2619)

Rakazo 在 PostgreSQL 中使用 `computers` 表来管理逻辑计算机。

我们将这个数据模型中的重要字段按照职责进行分类。

| 字段 | 含义 |
|---|---|
| `id` | Rakazo 内部 Computer ID |
| `spaceId` | 所属 Space |
| `scope` | Computer 共享范围，默认 `team` |
| `scopeKey` | 唯一范围标识 |
| `kind` | Provider 类型，例如 `boat` |
| `providerRef` | Boat 等 Provider 的实际实例标识 |
| `state` | 当前生命周期状态 |
| `homeKey` | 持久化工作区标识 |
| `homeRevision` | 最近保存的工作区版本，初始为 `empty` |
| `homeRevisionAt` | 工作区最近保存时间 |
| `homeBackupPendingAt` | 尚未完成备份的标记时间 |
| `restorePending` | 工作区是否尚未完成恢复 |
| `homeStorageRevision` | 对象存储中的版本 |
| `homeStorageId` | 对象存储的随机标识 |
| `homeStorageKey` | 加密包装后的 Home 数据密钥 |
| `runningSince` | 本轮连续开机的起始时间 |
| `lastForegroundAt` | 最近前台活动时间 |
| `awakeUntil` | 用户要求保持唤醒的截止时间 |
| `controlFence` | 控制权限的 fencing token |
| `maintenanceId` | 维护操作的排他标识 |
| `pendingCreateKey` | 防止重复创建沙箱的随机 nonce |

最值得注意的是：

```prisma
providerRef String?
state       String @default("stopped")

homeKey      String @unique
homeRevision String @default("empty")
```

这意味着，**一个 Computer 可以在尚未创建实际沙箱的时候就已经存在于数据库中。**

假设我们观察到以下记录（示例数据）：

```json
{
  "id": "computer_001",
  "kind": "boat",
  "providerRef": null,
  "state": "stopped",
  "homeKey": "home_001",
  "homeRevision": "empty"
}
```

此时系统只建立了逻辑计算机，尚不需要对应的 Boat 实例。

### 3.2 Team Computer 和 Private Computer

Rakazo 并不是默认一个 Bot 对应一个独立的 Sandbox。

```mermaid
flowchart TD
    subgraph TEAM["Team Computer：同一个 Space 共享"]
        direction TB
        A["Bot A"] --> T["1 个 Sandbox"]
        B["Bot B"] --> T
        C["Bot C"] --> T
        T --> SH["共享文件和工具环境"]
    end
    subgraph PRIVATE["Private Computer：独立计算环境"]
        direction TB
        PA["Bot A"] --> SA["Sandbox A"]
        PB["Bot B"] --> SB["Sandbox B"]
        PC["Bot C"] --> SC["Sandbox C"]
    end
```

共享工作区的典型结构：

```text
/home/user/rakazo-home/
├── bots/
│   ├── bot-A/
│   └── bot-B/
├── shared/
└── .browser-profiles/
```

Team Computer 内，每个活跃 Bot 可以拥有独立的 X Display、Chrome 进程和浏览器登录状态。

但要特别注意：**Bot 的目录隔离不等于操作系统安全隔离。**

同一个 Team Computer 中的 Bot 共享操作系统和 Shell 权限。不同的、不互信的租户应使用不同 Computer，而不是仅依靠文件夹或执行租约隔离。

---

## 四、Computer 状态机

Computer 的主要状态包括：

| 状态 | 含义 |
|---|---|
| `stopped` | 已停止或尚未启动 |
| `booting` | 创建、唤醒或恢复中 |
| `running` | 计算机可正常使用 |
| `suspending` | 正在保存工作区或进行休眠 |
| `suspended` | 已休眠，等待下次唤醒 |
| `error` | 启动或运行过程发生故障 |
| `quarantined` | 存在数据或机器安全风险，需要恢复操作 |

### 4.1 状态转换图

```mermaid
stateDiagram-v2
    [*] --> stopped
    stopped --> booting: 首次使用
    suspended --> booting: 再次使用
    booting --> running: 创建或恢复成功
    booting --> error: 安全回滚
    booting --> quarantined: 无法安全恢复
    running --> suspending: 申请休眠或保存
    suspending --> suspended: 停止成功
    suspending --> running: 新任务或保存失败
    running --> stopped: 主动停止
    running --> quarantined: 损坏或无法安全停止
    error --> booting: 重新启动或恢复
    quarantined --> booting: Recover / Update / Reset
```

相关实现：

- [computer-lifecycle.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/computers/computer-lifecycle.ts)
- [computer-idle.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/computers/computer-idle.ts)
- [computer-recovery.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/computers/computer-recovery.ts)

注意 `suspending` 不一定最终变成 `suspended`。有时它只是为了排他地导出工作区，保存结束后便恢复 `running`。

这也说明：**Computer.state 同时承担生命周期管理与部分并发协调职责，不只是给前端显示的状态。**

---

## 五、Sandbox 是在什么时候创建的？

这部分是第三课 Pi Agent Loop 与第四课的连接点。

### 5.1 Lazy Provision：延迟创建

文件：[run-assembly-capabilities.ts#L265-L355](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runs/assembly/run-assembly-capabilities.ts#L265-L355)

关键函数：

- `prepareRunComputer()`
- `lazyRunComputer()`
- `waitForRunComputerLease()`
- `provisionComputer()`

下面是第 294 行附近的核心逻辑（省略一些参数和辅助处理）：

```typescript
const runComputer = lazyRunComputer(
  async () => {
    if (!hold.computerLease) {
      hold.computerLease = await waitForRunComputerLease(
        deps.prisma,
        {
          computerId: storedComputer.id,
          botId: bot.id,
          runId,
          workerId: hold.workerId,
          runFence: hold.fence,
        },
        context.signal,
        deps.realtime,
      );
    }

    const computer = await provisionComputer(
      deps,
      storedComputer.id,
      context,
      "bot",
    );

    scheduleComputerSleep(
      deps.jobs,
      storedComputer.id,
    );

    return computer;
  }
);
```

注意这里传给 `lazyRunComputer()` 的是一个异步函数，而不是直接执行 `provisionComputer()`。

只有 Agent 真正需要 Computer 的时候，才会执行这个函数。

### 5.2 两种用户请求的区别

**场景 A：用户说「帮我解释一下 TCP 协议」**

```mermaid
flowchart TD
    U["用户"] --> R["Run Engine"]
    R --> P["Pi Agent"]
    P --> M["LLM"]
    M --> A["返回回答"]
```

纯模型问答无需启动 Computer。

**场景 B：用户说「执行 Python，生成一份 Excel 报表」**

```mermaid
flowchart TD
    U["用户"] --> R["Run Engine"]
    R --> P["Pi Agent"]
    P --> M["LLM"]
    M --> TC["Tool Call"]
    TC --> LE["获取 Computer 租约"]
    LE --> C["启动或恢复 Computer"]
    C --> S["Shell 执行"]
    S --> TR["Tool Result"]
    TR --> P
```

第一次真正使用 Computer 的工具才触发启动。

这也是它与每个用户长期运行一个完整 Hermes Agent 进程的架构差异。

Rakazo 常驻的是服务端 Agent 基础设施，远程计算环境可以按需使用。

---

## 六、Boat Sandbox 创建源码流程

### 6.1 源码阅读顺序

| 顺序 | 文件 | 核心函数 |
|---|---|---|
| 1 | [computer-lifecycle.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/computers/computer-lifecycle.ts#L140) | `provisionComputer()` |
| 2 | [boat-sandbox.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/providers/computer/boat/boat-sandbox.ts#L244-L338) | `provision()`、`provisionOnce()` |
| 3 | [boat-client.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/providers/computer/boat/boat-client.ts) | Boat SDK 请求封装 |
| 4 | [boat-lifecycle.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/providers/computer/boat/boat-lifecycle.ts) | `ensureRunnable()` |
| 5 | [computer-workspace.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/computers/computer-workspace.ts#L98-L129) | `restoreComputerWorkspace()` |

### 6.2 第一步：取得启动权

`provisionComputer()` 先读取 `computers` 表。

如果数据库显示 `running`，并且 Provider 确认沙箱仍在运行，那么直接复用，不必重新启动。

否则，它尝试使用条件更新取得启动权。

源码第 386–404 行，简化后如下：

```typescript
const claimed = await deps.prisma.computer.updateMany({
  where: {
    id: computerId,
    ...claimWhere,
    pendingCreateKey: existing.pendingCreateKey,
    restorePending: existing.restorePending,
    maintenanceId: existing.maintenanceId ?? null,
  },
  data: {
    state: "booting",
    updatedAt: claimStamp,
  },
});

if (claimed.count !== 1) {
  throw busy("claim_lost");
}
```

这里使用的思想叫 **CAS（Compare-And-Swap，比较并交换）**。

两个 Worker 同时读取到 `stopped` 时，只有成功执行条件更新的那个 Worker 获得启动权。

这样就避免了两个 Worker 同时为一个 Computer 创建两个收费的 Boat 实例。

### 6.3 第二步：向 Boat 申请机器

`BoatSandboxProvider.provisionOnce()` 中构造创建请求：

```typescript
const createSandboxRequest = {
  ttlSeconds: BOAT_TTL_SECONDS,
  noEnv: true,
  env: {
    RAKAZO_BOT_ID: request.botId,
    RAKAZO_SANDBOX: "computer",
  },
  ...(snapshot ? { from: snapshot } : {}),
  ...(type ? { type } : {}),
};
```

其中：

```typescript
export const BOAT_TTL_SECONDS = 2 * 60 * 60;
```

即 7200 秒。

| 参数 | 作用 |
|---|---|
| `ttlSeconds` | Boat 自动归档时间窗口 |
| `from` | 从预构建基础 Snapshot 创建 |
| `type` | 沙箱机器配置 |
| `noEnv` | 不继承 Boat 账户环境变量 |
| `env` | Rakazo 显式传入的环境变量 |

这里还有一个很好的工程设计：创建请求带有幂等键。

```typescript
const idempotencyKey = nonce
  ? createHash("sha256")
      .update(nonce)
      .update(JSON.stringify(createSandboxRequest))
      .digest("hex")
  : undefined;
```

nonce 和选定的 Snapshot 会在启动期间持久化到：

- `pendingCreateKey`
- `pendingCreateTemplate`

如果 Boat 已成功创建机器，但是 HTTP 响应丢失，重试时可以使用相同的请求和幂等键，而不是重新创建一台机器。

这是处理分布式系统中 **请求结果不确定** 问题的典型设计。

### 6.4 第三步：初始化并恢复文件

Boat 返回实例之后，还不能认为 Computer 已经就绪。

`provisionComputer()` 继续执行：

```typescript
await prepare(current);

if (restores) {
  await restoreComputerWorkspace(
    deps.home,
    deps.sandbox,
    existing.homeKey,
    current,
    context,
  );
}

await ensureComputerWorkspaceLayout(...);
```

这里包括：

1. 准备沙箱运行环境。
2. 判断是否需要恢复工作区。
3. 从持久化存储导入文件。
4. 建立 Team 或 Private 工作目录。
5. 完成必要的浏览器环境配置。
6. 将 Computer 状态更新为 `running`。

只有这些步骤完成后，Agent 才能正式使用这台 Computer。

### 6.5 创建完整时序图

```mermaid
sequenceDiagram
    participant Pi as Pi Agent
    participant R as Run Engine
    participant DB as PostgreSQL
    participant C as Computer Lifecycle
    participant B as Boat
    participant H as HomeStore

    Pi->>R: shell / file tool call
    R->>DB: 获取 execution lease
    R->>C: provisionComputer()
    C->>DB: 查询 Computer
    C->>DB: CAS stopped → booting
    C->>DB: 保存创建 nonce 和模板
    C->>B: create(snapshot, TTL, idempotencyKey)
    B-->>C: sandbox.id
    C->>B: prepare()
    opt 存在历史工作区且需要恢复
        C->>H: exportHome / storedArchive
        H-->>C: 工作区文件流
        C->>B: importWorkspace()
    end
    C->>DB: 更新 providerRef 和 running
    C-->>R: ComputerRef
    R->>B: execute(command)
    B-->>R: ProcessEvent / output
    R-->>Pi: Tool Result
```

这张图需要记住的重点是：

**创建 Boat、恢复用户文件、数据库正式激活，分别是不同的步骤。**

---

## 七、Boat 沙箱创建与休眠模拟

下面通过八个阶段展示正常生命周期。这是基于源码机制制作的简化教学模型，ID 和版本都是示例，不会真的调用 Boat API。

```mermaid
flowchart TD
    A["1. stopped<br/>创建 Computer 记录"] --> B["2. booting<br/>CAS 取得启动权"]
    B --> C["3. running<br/>Boat 完成初始化"]
    C --> D["4. running<br/>任务完成，保存工作区"]
    D --> E["5. suspending<br/>检测空闲，取得休眠权"]
    E --> F["6. suspended<br/>Boat 已归档"]
    F --> G["7. booting<br/>新任务触发 resume"]
    G --> H["8. running<br/>恢复原实例"]
    H -.-> D
```

逐步观察 PostgreSQL 与 Boat 实例状态：

| 阶段 | Computer.state | Boat 状态 | providerRef | homeRevision | 当前事件 |
|---|---|---|---|---|---|
| 1 | stopped | 未创建 | NULL | empty | 创建逻辑 Computer 记录 |
| 2 | booting | 正在分配 | NULL | empty | CAS 取得启动权，发起 create 请求 |
| 3 | running | running | sbx_demo_001 | empty | Boat 已初始化，Computer 正式激活 |
| 4 | running | running | sbx_demo_001 | rev_001 | 任务执行结束，工作区保存成功 |
| 5 | suspending | running | sbx_demo_001 | rev_001 | 检测空闲，取得休眠权并保存工作区 |
| 6 | suspended | archived | sbx_demo_001 | rev_002 | Boat 归档完成，Computer 已休眠 |
| 7 | booting | resuming | sbx_demo_001 | rev_002 | 新任务到来，调用 resume 复用原实例 |
| 8 | running | ready | sbx_demo_001 | rev_002 | 同一台逻辑 Computer 恢复运行 |
{: .rakazo-step-table data-rakazo-steps="Boat 沙箱生命周期"}

在上面的所有阶段，Computer ID 都是 `computer_001`。

观察这个例子：Computer ID 始终没有发生变化，正常归档和恢复过程中 `providerRef` 也保持不变。但如果 Provider 磁盘已经丢失，就可能换一个新的 `providerRef`。

---

## 八、Sandbox 空闲检测与自动休眠

### 8.1 默认多久休眠？

在这个 commit 中，有几个不同的计时器。

| 计时器 | 默认值 | 标识 |
|---|---:|---|
| Rakazo 默认空闲时间 | 10 分钟 | `SANDBOX_IDLE_MS` |
| Boat 实例 TTL | 2 小时 | `BOAT_TTL_SECONDS` |
| 执行租约有效期 | 5 分钟 | `EXECUTION_LEASE_MS` |
| Run 租约续期周期 | 60 秒 | `RUN_HEARTBEAT_MS` |

源码：[computer-idle-policy.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/computers/computer-idle-policy.ts)

```typescript
export const DEFAULT_SANDBOX_IDLE_MS =
  10 * 60 * 1000;

export const DEFAULT_COMPUTER_MAX_ACTIVE_MS =
  2 * 60 * 60 * 1000;
```

这两个 2 小时也不是同一个机制：

- Boat TTL 是 Provider 的自动归档期限。
- `COMPUTER_MAX_ACTIVE_MS` 是 Rakazo 对运行收费的 Computer 的被动运行时间限制，有活跃任务等例外。

因此，不能简单理解为 Boat 每运行两小时就一定会被关闭。

### 8.2 Rakazo 如何调度休眠？

源码：[computer-idle-schedule.ts#L21-L40](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/computers/computer-idle-schedule.ts#L21-L40)

关键函数：

```typescript
scheduleComputerSleep()
```

它并非仅在某个 Worker 进程中设置一个长期的 `setTimeout()`。

而是通过 `JobPublisher` 提交一个延迟执行的：

```text
computer.sleep
```

后台任务。

简化逻辑如下：

```typescript
const idleAt = Date.now() + sandboxIdleMs();

jobs.enqueue(
  computerSleepJob(computerId, new Date(idleAt))
);
```

这样即使 API 或 Worker 重启，后台任务仍可以继续调度。

此外，还有一个重要的兜底机制：

```typescript
createIdleComputerSweeper()
```

默认约每 10 分钟扫描一次可能仍在运行的 Computer。

如果某个休眠任务因 Worker 崩溃、重试耗尽等原因丢失，Sweeper 会补充安排休眠检查。

### 8.3 判断 Computer 是否真的空闲

源码：[computer-idle.ts#L359-L507](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/computers/computer-idle.ts#L359-L507)

关键函数：

```typescript
sleepComputerIfIdle()
```

它不是时间到了就直接调用 `stop()`。

而是进行多层判断：

```mermaid
flowchart TD
    A["computer.sleep 后台任务"] --> B{"仍需休眠检查？"}
    B -->|否| Z["结束"]
    B -->|是| C{"活跃 Run 或执行租约？"}
    C -->|是| H["延后检查并按需保活"]
    C -->|否| D{"用户控制或有效 Keep Awake？"}
    D -->|是| H
    D -->|否| E{"需保留的后台工作？"}
    E -->|是| H
    E -->|否| F["CAS 取得休眠权"]
    F --> G["保存工作区"]
    G --> I{"新任务或条件变化？"}
    I -->|是| J["放弃休眠，恢复 running"]
    I -->|否| K["调用 Provider.stop"]
    K --> L["更新 suspended"]
```

这是正常分支的简化示意，额度耗尽、主动关机、磁盘损坏等场景有额外处理。

例如，后台仍然跑着一个 Shell 任务时，Rakazo 会检查它是否应继续保持唤醒，而不是因为 Agent 当前没有调用 LLM 就立刻关闭 Computer。

默认情况下，收费 Computer 的普通后台工作还有 2 小时的运行上限：

```env
COMPUTER_BACKGROUND_WORK_MAX_ACTIVE_MS=7200000
```

### 8.4 休眠前数据库如何变化？

在 `sleepComputerIfIdle()` 第 488 行附近，简化逻辑如下：

```typescript
const recorded = await deps.prisma.computer.updateMany({
  where: {
    id: computerId,
    state: computer.state,
    maintenanceId: null,
    providerRef: computer.providerRef,
    updatedAt: computer.updatedAt,
    executionLeases: ...,
  },
  data: {
    state: "suspending",
    updatedAt: checkpointedAt,
    homeBackupPendingAt: checkpointedAt,
  },
});
```

这一步取得休眠权，随后才允许导出工作区。

保存成功后更新：

```typescript
{
  homeRevision: revision,
  homeRevisionAt: checkpointedAt,
  homeBackupPendingAt: null
}
```

Provider 停止成功之后：

```typescript
{
  state: "suspended",
  runningSince: null,
  awakeUntil: null,
  lastForegroundAt: null
}
```

正常情况下保留 `providerRef`，以便下次恢复原 Boat Sandbox。

### 8.5 如果工作区保存失败怎么办？

Rakazo 不会简单地认为备份失败也可以直接删除机器。

根据实际源码，它会区分情况：

| 情况 | 处理策略 |
|---|---|
| 普通导出或存储失败 | 通常放弃休眠，后续重试 |
| 出现新的 Run | 取消休眠，恢复 `running` |
| Provider 已经暂停 | 根据现有磁盘情况完成状态协调 |
| 工作区过大，但 Provider 可以保留磁盘 | 在适用条件下仍可尝试正常停止 |
| 系统严重损坏，已无法导出 | 尝试保留最后可用的 Provider 磁盘 |
| 无法安全恢复 | 可能进入异常状态，要求 Recover |

这也是源码比简单示例复杂很多的原因：**既要控制计算成本，又不能轻易丢失用户尚未备份的工作。**

---

## 九、Boat 是如何停止和恢复的？

关键文件：

- [boat-sandbox.ts#L745-L792](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/providers/computer/boat/boat-sandbox.ts#L745-L792)
- [boat-lifecycle.ts#L153-L306](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/providers/computer/boat/boat-lifecycle.ts#L153-L306)

### 9.1 停止不是 Delete

Boat Provider 的正常停止请求为：

```typescript
await this.client.stop(
  {
    sandboxId: id,
    stopRequest: {
      exact: true,
    },
  },
  {
    signal: context.signal,
  },
);
```

随后：

```typescript
await this.lifecycle.waitForArchive(...);
```

等待 Boat 实例真正进入 `archived` 状态。

这里要区分三种操作：

| 操作 | 含义 |
|---|---|
| `stop()` | 停止计算并归档机器 |
| `resume()` | 恢复已归档的机器 |
| `destroy()` | 删除实际机器 |

正常休眠使用的是 `stop()`，而不是 `destroy()`。

### 9.2 恢复原 Sandbox

`BoatLifecycle.ensureRunnable()` 会先读取 Boat 实例的实际状态。

源码中定义了：

```typescript
export const RUNNABLE_STATES = new Set([
  "ready",
  "idle",
  "running",
]);
```

如果实例已经处于可运行状态，直接复用。

如果实例是 `archived`，则调用：

```typescript
await this.client.resume(
  {
    sandboxId: id,
    resumeRequest: {
      noEnv: true,
      ttlSeconds,
      ...(type ? { type } : {}),
    },
  },
  { signal },
);
```

关键点是仍使用之前的 `sandboxId`。

### 9.3 如果原沙箱无法恢复

Rakazo 对实际 Provider 状态进行了多种判断。

| Boat 状态 | Rakazo 行为 |
|---|---|
| ready / idle / running | 直接复用 |
| archived | 调用 resume |
| archiving | 等待归档结束 |
| error | 尝试 recover，必要时进一步恢复 |
| cancelled / 数据过期 | 原实例不可用，满足条件时创建替代实例 |

另外它会比较：

```text
Computer.homeRevisionAt
        VS
Boat.snapshotCompletedAt
```

如果 Rakazo 保存的工作区比 Boat 的磁盘 Snapshot 更新，就需要优先保护较新的工作区。

有可靠、已验证的旧 Snapshot 时，可以将其作为基础机器，再覆盖恢复较新的工作区；不满足条件时，则创建新机器并恢复文件。

### 9.4 正常恢复时序图

```mermaid
sequenceDiagram
    participant W as Run Worker
    participant DB as PostgreSQL
    participant L as Computer Lifecycle
    participant B as Boat
    participant H as HomeStore

    W->>DB: 获取计算机使用权
    W->>L: provisionComputer()
    L->>DB: suspended → booting
    L->>B: get(providerRef)
    alt 原机器可恢复
        B-->>L: archived
        L->>B: resume(providerRef)
        B-->>L: ready
    else 原机器不可恢复且允许替换
        L->>B: create()
        B-->>L: 新 sandboxId
        L->>H: 获取最近保存版本
        H-->>L: 工作区文件流
        L->>B: importWorkspace()
    end
    L->>DB: running + providerRef
    L-->>W: ComputerRef
    W->>B: 执行工具
```

还有一个区别：**磁盘状态恢复不等于进程状态恢复。**

Boat 冷恢复后，原来正在运行的 Python 程序、后台进程等可能已经不存在，即使文件仍然完好。需要长期恢复的服务应该通过可重现的启动配置或服务管理机制重新启动。

### 9.5 Boat TTL 为什么还需要续期？

Boat 自身的归档时间独立于 Rakazo 的休眠调度。

在活跃计算期间，Rakazo 可以通过以下请求延长 Boat TTL：

```typescript
this.client.update({
  sandboxId,
  updateSandboxRequest: {
    ttlSeconds,
  },
});
```

实现位于：

[boat-lifecycle.ts#L93-L136](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/providers/computer/boat/boat-lifecycle.ts#L93-L136)

普通状态查询不会自动延长 TTL。长时间运行的任务可以通过 Run heartbeat 按约 10 分钟的周期向 Provider 保活。

---

## 十、文件持久化原理

这是本节课里最值得深入学习的部分之一。

### 10.1 Rakazo 有两层数据保护

```mermaid
flowchart TD
    C["运行中的 Boat Sandbox"] --> A["第一层：Boat 原生磁盘 Snapshot"]
    C --> B["第二层：Rakazo AgentHomeStore"]
    A --> R["恢复原机器，保留较完整的磁盘状态"]
    B --> H["恢复可移植工作区，不依赖原 Sandbox ID"]
    H --> S["本地磁盘 / 对象存储"]
    R --> N["Computer 恢复运行"]
    S --> N
```

**第一层：Boat 原生磁盘 Snapshot**

- 恢复原有机器。
- 保存更完整的磁盘状态。
- 减少恢复时重新配置的成本。

**第二层：Rakazo AgentHomeStore**

- 保存可移植的工作区。
- 不依赖原 Sandbox ID。
- 支持跨 Provider 恢复。
- 支持本地磁盘、对象存储等后端。

为什么要做两层保存？

因为一个可恢复的 Boat 实例，并不等于一个长期可靠、与供应商无关的数据存储系统。

Rakazo 将 `providerRef` 当作快速恢复的途径，而不是持久化数据的唯一来源。

### 10.2 Boat 的工作区目录

源码：[boat-files.ts#L80-L81](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/providers/computer/boat/boat-files.ts#L80-L81)

```typescript
export const BOAT_HOME = "/home/user";

export const BOAT_WORKSPACE =
  `${BOAT_HOME}/rakazo-home`;
```

真正的可移植工作区是：

```text
/home/user/rakazo-home
```

而不是整个 Linux 系统。

| 内容 | 可移植 Home 是否保存 |
|---|---|
| 用户创建的文档 | 是 |
| Python 脚本 | 是 |
| 用户项目源码 | 是 |
| Chrome Profile、登录状态 | 是，排除临时缓存等 |
| 工作区内的可持久化 CLI 配置 | 是 |
| `node_modules` | 否 |
| `.venv` | 否 |
| `.cache` | 否 |
| `.next`、`.turbo` | 否 |
| `*.log` | 否 |
| 工作区外的系统软件包 | 否 |
| 内存中的运行进程 | 否 |

这里的“否”指 Rakazo 可移植 Home 备份，并不表示 Boat 正常磁盘归档一定会删除这些内容。

这样设计可以减少备份的数据量，并使工作区可以跨不同 Provider 恢复。

### 10.3 Checkpoint 在什么时候执行？

主要有以下几个时机：

1. Run 正常完成。
2. Run 失败后的相关保存流程。
3. Computer 自动休眠之前。
4. 用户主动停止 Computer 之前。
5. Computer 更新、替换等维护操作期间。

核心函数：

[computer-workspace.ts#L417-L714](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/computers/computer-workspace.ts#L417-L714)

```typescript
checkpointComputerWorkspace()
```

以及：

```typescript
checkpointRunComputerWorkspace()
checkpointAndRecordComputerWorkspace()
restoreComputerWorkspace()
```

特别注意：[run-complete.ts#L109-L217](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/runs/lifecycle/run-complete.ts#L109-L217) 中，满足特定条件的对象存储备份可以在 Run 最终回复提交之后执行，并通过 `computer.checkpoint` 后台任务兜底。

所以：

**Run 完成不严格等于所有文件已经成功备份到对象存储。**

### 10.4 实际保存过程

```mermaid
sequenceDiagram
    participant W as Worker
    participant C as Computer
    participant P as Boat Provider
    participant S as HomeStore
    participant DB as PostgreSQL

    W->>DB: 检查生命周期与租约
    W->>C: checkpointComputerWorkspace()
    C->>P: exportWorkspace()
    P->>P: 停止受管理的浏览器进程
    P-->>C: 工作区文件流
    C->>C: 过滤缓存及检查保存限制
    C->>S: commit(homeKey, workspace)
    S->>S: 保存并验证适用的版本
    S-->>C: revision
    C->>DB: 记录 homeRevision
    DB-->>W: 保存完成
```

Boat 导出前会关闭受管理的浏览器进程，以降低 Chrome Cookie、登录状态、Profile 数据库在复制过程中出现不一致的风险。

源码：[boat-sandbox.ts#L638-L670](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/providers/computer/boat/boat-sandbox.ts#L638-L670)。

---

## 十一、AgentHomeStore 与对象存储

### 11.1 存储抽象层

入口文件：

[packages/adapters/src/storage/create-home-store.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/storage/create-home-store.ts)

核心函数：

```typescript
createAgentHomeStore()
```

这个版本支持以下 Home 存储方式：

```mermaid
flowchart TD
    A["AgentHomeStore"] --> B["LocalAgentHomeStore"]
    A --> C["ObjectAgentHomeStore"]
    A --> D["RemoteDiskAgentHomeStore"]
    B --> E["DATA_DIR / 持久化卷"]
    C --> F["S3 兼容对象存储"]
    C --> G["Azure Blob Storage"]
    D --> H["远程 POSIX 磁盘"]
```

普通 Agent 工具不需要关心底层使用的是本地磁盘、S3 还是 Azure Blob。

### 11.2 LocalAgentHomeStore

源码：[storage/home.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/storage/home.ts)

目录结构：

```text
DATA_DIR/
├── homes/
│   └── <homeKey>/
├── home-revisions/
├── staging/
└── home-downloads/
```

该实现保留最新的 Home 工作区，使用临时 staging 目录准备新的文件副本，再替换当前副本。

对于 Docker 这类直接挂载 Home 的 Provider，很多情况下不需要远程上传工作区，只需要保存或推进相应的版本标记。

### 11.3 ObjectAgentHomeStore

源码：[storage/home-object-store.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/storage/home-object-store.ts)

可以通过以下配置启用：

```env
OBJECT_STORAGE_BUCKET=rakazo-homes
OBJECT_STORAGE_PROTOCOL=s3
OBJECT_STORAGE_ENDPOINT=https://storage.example.com
OBJECT_STORAGE_REGION=us-east-1
OBJECT_STORAGE_ACCESS_KEY_ID=...
OBJECT_STORAGE_SECRET_ACCESS_KEY=...
```

对象存储中的一般完整归档格式为：

```text
homes/<storageId>/<revision>
```

而不是每个用户文件对应一个独立的 S3 对象。

```mermaid
flowchart TD
    A["Boat 工作区<br/>report.xlsx / script.py / project / browser profile"]
    A -->|"打包、按配置压缩、加密"| B["Home Archive"]
    B --> C["S3 / Azure Blob"]
    C --> D["homes/storage-123/rev-456"]
```

每个 Home 有自己的数据密钥，加密包装后的密钥保存在 PostgreSQL 的 `homeStorageKey` 字段中。

对象存储中的归档使用带认证的加密，绑定 Home 标识和版本，防止将不同版本或者不同用户的加密对象错误地混用。

### 11.4 先上传，再提交版本

`ObjectAgentHomeStore.upload()` 有一个重要的顺序：

1. 取得原来的持久化版本。
2. 生成新的 revision。
3. 上传归档或增量数据。
4. 完成适用的校验。
5. 调用 `records.advance()` 条件更新当前版本。
6. 清理不再需要的旧版本和孤立对象。

如果两个 Worker 同时备份：

```text
原版本：R1

Worker A：准备保存 R2
Worker B：准备保存 R3

Worker A：上传成功，R1 → R2
Worker B：发现当前版本已经不是 R1
Worker B：不能直接覆盖 R2
```

这种方式可以防止一个耗时较长的旧保存操作，在较新的保存完成之后反过来覆盖最新数据。

源码中的异常：

```typescript
HomeSaveConflictError
```

值得注意的是，这个 commit 的实际源码已经包含历史版本保留机制。[home-versions.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/storage/home-versions.ts) 定义保留最近两个版本以及最近七天窗口内每天的首个版本等规则，并非所有旧对象都会在新版本上传后立即删除。

### 11.5 增量备份：该 commit 已支持

这是进一步降低对象存储流量和备份时间的设计。

默认不开启，需要：

```env
HOME_STORAGE_COMPRESSION=zstd
HOME_STORAGE_INCREMENTAL=true
```

源码：

- [home-incremental.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/storage/home-incremental.ts)
- [home-object.ts](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/storage/home-object.ts)
- [增量备份说明](https://github.com/elie222/rakazo/blob/74b5350a/docs/self-host-storage.md#incremental-remote-backups)

假设一个工作区有四个数据块，之后修改了其中一个：

```mermaid
flowchart TD
    subgraph R1["第一次保存 R1"]
        direction LR
        A1["A"]
        B1["B"]
        C1["C"]
        D1["D"]
    end
    subgraph R2["第二次保存 R2"]
        direction LR
        A2["A"]
        B2["B"]
        C2["C2"]
        D2["D"]
    end
    A1 -->|复用| A2
    B1 -->|复用| B2
    C1 -->|修改，新上传| C2
    D1 -->|复用| D2
    classDef changed fill:#ccefd6,stroke:#26966b,color:#173b24
    class C2 changed
```

通过内容哈希识别可以复用的数据块，而不是单纯依赖文件修改时间。

Boat 的增量机制包括：

- 较大的文件按 8 MiB 数据块处理。
- 相同内容的数据块可以复用。
- 小文件可以组合成数据包。
- 每个 UTC 日建立独立基线。
- 中断的流式保存，在符合条件时可以继续复用已上传数据块。
- Boat 可以将增量导出直接流式写入对象存储，避免完整工作区在 API 主机上落一次 staging 磁盘。

这种设计对多租户 SaaS 很有价值，因为用户可能积累大量项目文件，而每次 Run 实际只修改其中很小一部分。

默认工作区保存限制为 20 GiB 和 100 万文件，可配置：

```env
WORKSPACE_SAVE_MAX_GB=20
```

即使使用增量上传，限制仍按原始工作区文件计算。

---

## 十二、并发租约：如何保证多 Worker 不发生冲突？

### 12.1 Rakazo 有不同层次的租约

| 机制 | 保护对象 |
|---|---|
| Run Lease | 防止多个 Worker 同时执行同一个 Run |
| Computer Execution Lease | 协调同一个 Bot 对共享 Computer 的执行权限 |
| Screen / Control Lease | 防止无权限的 Bot 或用户操作桌面 |
| Boot / Suspension Claim | 防止并发创建、休眠、恢复机器 |
| Home 保存租约与版本检查 | 防止并发备份覆盖数据 |

不能将它们理解为同一把全局锁。

### 12.2 ComputerExecutionLease 数据库模型

文件：[schema.prisma#L2695-L2711](https://github.com/elie222/rakazo/blob/74b5350a/packages/db/prisma/schema.prisma#L2695-L2711)

```prisma
model ComputerExecutionLease {
  id         String   @id @default(cuid())
  computerId String
  botId      String
  runId      String
  fence      Int      @default(0)
  expiresAt  DateTime
  createdAt  DateTime @default(now())
  updatedAt  DateTime @updatedAt

  @@unique([computerId, botId])
  @@map("computer_execution_leases")
}
```

重点：

```prisma
@@unique([computerId, botId])
```

意味着 Team Computer 的执行租约并不是整个 Computer 只能给一个 Bot 使用。

而是同一台 Computer 上，每个 Bot 同一时间只有一个对应的执行租约持有者。

```mermaid
flowchart TD
    subgraph TEAM["同一个 Team Computer"]
        direction TB
        A["Bot A / Run 001"] --> LA["Bot A 的有效租约"]
        B["Bot B / Run 002"] --> LB["Bot B 的有效租约"]
        C["Bot A / Run 003"] -.-> WAIT["等待 Bot A 的租约"]
        WAIT -.-> LA
        LA --> S["共享 Sandbox"]
        LB --> S
    end
```

不同 Bot 可以并发工作，但同一个 Bot 的计算机驱动权限受到协调。

Private / Member Computer 则还有 `acquireDedicatedScreenLeaseFence()` 等专用屏幕权限协调路径，并不完全复用 Team Computer 的租约模式。

### 12.3 Fencing Token 到底解决了什么问题？

源码：[computer-execution-lease.ts#L310-L401](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/computers/computer-execution-lease.ts#L310-L401)

当旧租约已经过期或者符合当前 Run 的重新取得条件，源码执行：

```typescript
data: {
  runId: input.runId,
  expiresAt,
  fence: {
    increment: 1,
  },
}
```

假设 Worker A 出现网络故障：

```mermaid
sequenceDiagram
    participant A as Worker A
    participant DB as PostgreSQL
    participant B as Worker B

    A->>DB: 获取租约 fence=1
    Note over A: 网络中断，无法续期
    Note over DB: 5 分钟有效期结束
    B->>DB: 取得租约 fence=2
    DB-->>B: 成功
    Note over A: 网络恢复
    A->>DB: 使用旧 fence=1 续期
    DB-->>A: 更新行数为 0
    Note over A: 失去使用权，终止旧执行
```

如果只有租约有效期，而没有 fence，旧 Worker 恢复后可能继续尝试操作计算机。

Fence 的作用是让系统区分旧持有者和新持有者，拒绝过期权限的续期、释放和受保护的操作。

不过，不能将其理解为能够强行撤销一个已经在远程系统中执行、无法中断的所有操作；它主要保护实现了 fencing 检查的边界。

### 12.4 为什么释放租约不删除数据库记录？

源码：[computer-execution-lease.ts#L562-L575](https://github.com/elie222/rakazo/blob/74b5350a/packages/adapters/src/computers/computer-execution-lease.ts#L562-L575)

释放时，系统保留过期状态的记录，而不是直接删除。

原因是如果删除之后重新创建，fence 可能重新从 1 开始，无法保持该 Bot 的权限代际关系。

这叫保留 **expired tombstone（过期墓碑记录）**。

### 12.5 休眠时突然有新 Run 怎么办？

这是非常典型的竞态条件，也是本课最重要的并发实验之一。

```mermaid
sequenceDiagram
    participant S as Sleep Worker
    participant DB as PostgreSQL
    participant R as Run Worker
    participant B as Boat

    S->>DB: CAS running → suspending
    S->>B: 导出工作区
    R->>DB: 获取新 Run 的执行租约
    R->>R: 等待 Computer 状态稳定
    S->>DB: 导出结束后重新检查活跃 Run
    DB-->>S: 存在新的 Run
    S->>DB: suspending → running
    Note over S,B: 放弃停止 Boat
    R->>DB: 确认 running
    R->>B: 复用原机器执行工具
```

如果新 Run 到来时 Provider 的停止已经开始，则等待停止结束，再恢复机器。

Rakazo 通过 **休眠前检查、条件更新、保存后重新检查、启动等待** 共同协调这个过程。

---

## 十三、动手实验

建议按照以下顺序做。先跑无需 API Key 的原有测试，再使用自己的 Boat 环境进行真实观察。

### 实验一：固定版本与定位源代码

在你的 Mac 或 Linux 开发环境执行：

```bash
git clone https://github.com/elie222/rakazo.git

cd rakazo

git checkout 74b5350a

git rev-parse HEAD
```

应对应完整 commit：

```text
74b5350a1f6db16e5d8b495fa7d510e21c377929
```

然后搜索本节课的核心函数：

```bash
rg -n \
'provisionComputer|sleepComputerIfIdle|checkpointComputerWorkspace|restoreComputerWorkspace|acquireComputerExecutionLease' \
packages/adapters/src
```

尝试不看课程解释，自己画出五个函数之间的调用关系。

### 实验二：使用离线测试验证生命周期

安装项目依赖后，在仓库根目录执行：

```bash
pnpm exec vitest run \
  packages/adapters/src/providers/computer/boat/boat-sandbox.test.ts \
  packages/adapters/src/computers/computer-lifecycle.test.ts \
  packages/adapters/src/computers/computer-idle.test.ts
```

这些是仓库现有的测试文件，通过 Fake Boat API 操作模拟实例和时钟，无需调用真实的大模型或 Boat 云沙箱。

建议重点阅读以下已经存在的测试用例：

| 测试名称中的关键词 | 验证目的 |
|---|---|
| `resumes an archived sandbox` | 验证归档实例恢复 |
| `checkpoints before suspending` | 验证先备份再休眠 |
| `waits for a sleep a run turned back` | 验证新任务取消休眠 |
| `restores the workspace and records the new reference` | 验证替换实例和文件恢复 |
| `does not let a late renewal resurrect a released lease` | 验证旧租约无法复活 |

可以单独运行某个测试：

```bash
pnpm exec vitest run \
  packages/adapters/src/computers/computer-idle.test.ts \
  -t 'checkpoints before suspending'
```

建议同时阅读 `boat-simulation.test.ts`，了解它如何模拟请求失败、请求已成功但响应丢失、并发恢复等问题。可以使用 `rg --files | grep boat-simulation.test.ts` 定位文件。

### 实验三：观察真实 Computer 的数据库状态

在测试环境配置 API 和 Worker：

```env
SANDBOX_IDLE_MS=60000
```

将休眠检查的默认等待时间从 10 分钟缩短为 60 秒。

该版本普通非零空闲时间最小为 30 秒，低于此值的无效配置会回退至默认值；`0` 则有专门的关闭自动空闲休眠逻辑。

使用 Beekeeper Studio 或 `psql` 执行：

```sql
SELECT
    id,
    kind,
    scope,
    state,
    "providerRef",
    "homeRevision",
    "homeRevisionAt",
    "homeStorageRevision",
    "homeBackupPendingAt",
    "restorePending",
    "runningSince",
    "lastForegroundAt",
    "updatedAt"
FROM computers
ORDER BY "updatedAt" DESC;
```

然后在 Rakazo 中依次发送：

```text
请解释什么是 Kubernetes。
```

观察纯问答是否启动 Computer。

再发送：

```text
请在我的工作目录创建 lesson4.txt，
写入 checkpoint-test-001，
然后使用 shell 读取这个文件。
```

观察预期变化：

| 阶段 | state | providerRef |
|---|---|---|
| 初始 | stopped | NULL |
| 创建期间 | booting | 尚未正式激活 |
| 正常执行 | running | Boat 实例 ID |
| 保存与休眠 | suspending | 原实例 ID |
| 休眠完成 | suspended | 原实例 ID |
| 再次发送任务 | booting | 原实例 ID |
| 正常恢复 | running | 原实例 ID |

最后等待休眠完成，再发送：

```text
读取之前创建的 lesson4.txt。
```

确认文件内容是否仍存在，以及 `providerRef` 是否保持不变。

真实归档、队列处理、后台任务延迟都会影响时间，因此配置 60 秒不代表一定恰好在 60 秒后变成 `suspended`。

### 实验四：观察执行租约

```sql
SELECT
    "computerId",
    "botId",
    "runId",
    fence,
    "expiresAt",
    "expiresAt" > NOW() AS active,
    "updatedAt"
FROM computer_execution_leases
ORDER BY "updatedAt" DESC;
```

在同一个 Team Computer 中创建两个 Bot，然后分别发送需要 Shell 的任务。

你应该重点观察：

- 两个 Bot 能否各自持有一条有效租约。
- Run 完成后租约是否过期，而不是被直接删除。
- 同一个 Bot 再执行任务时 fence 是否增加。

### 实验五：测试对象存储和增量保存

在单独的测试部署中，配置 S3 兼容对象存储。

先使用默认完整备份方式保存 Home，再启用：

```env
HOME_STORAGE_COMPRESSION=zstd
HOME_STORAGE_INCREMENTAL=true
```

执行仓库已有的对象存储测试：

```bash
pnpm exec vitest run \
  packages/adapters/src/storage/home-object-store.test.ts
```

特别关注：

```bash
pnpm exec vitest run \
  packages/adapters/src/storage/home-object-store.test.ts \
  -t 'reuses encrypted payloads'
```

真实部署中可观察以下结构化日志：

| 日志或字段 | 用途 |
|---|---|
| `computer.provisioned` | 创建、恢复、复用机器耗时 |
| `computer.sleep_held` | 为什么没有休眠 |
| `computer.checkpoint` | 工作区保存情况 |
| `computer.suspended` | 休眠结果 |
| `sandbox.deadline` | Boat TTL 创建或续期 |
| `home.storage.uploaded` | 对象存储上传情况 |
| `home.reused.bytes` | 复用的数据量 |
| `home.object.bytes` | 实际写入对象存储的数据量 |
| `home.incremental` | 是否使用增量备份 |

真实 Boat 实验会产生计算和可能的存储费用。建议使用独立测试 Computer，不要主动删除生产环境中的 Provider 实例或持久化 Home。

---

## 十四、这种架构对于你做 Agent SaaS 有什么意义？

结合之前比较过的 Hermes、Boat、Docker，以及 API 和 Worker 多副本部署方案，Rakazo 最值得借鉴的是下面五个设计。

| 设计 | 带来的价值 |
|---|---|
| Agent 与 Sandbox 分离 | 用户发消息时不必先启动一个完整 Agent 服务 |
| Lazy Provision | 不使用计算机的任务不产生相应沙箱运行成本 |
| 自动休眠 | 降低大量低频用户的闲置成本 |
| 独立 HomeStore | 不被单一沙箱 Provider 锁定 |
| 数据库租约与幂等机制 | 支持多 API、Worker 实例协调运行 |

尤其是如果你打算用 Boat 或其他沙箱服务，为国内用户提供通用 Agent SaaS，建议保留这种职责分离。

对于熟悉的 Azure + Kubernetes 架构，可以考虑：

```mermaid
flowchart TD
    I["Ingress / API Gateway"] --> A["API 多副本"]
    A <-->|调度与状态| DB["PostgreSQL<br/>任务与租约"]
    W["Worker 多副本"] <-->|调度与状态| DB
    A <-->|远程计算| B["Boat"]
    W <-->|远程计算| B
    A <-->|持久化文件| S["Azure Blob"]
    W <-->|持久化文件| S
```

这是一种基于 Rakazo 已有能力给出的部署建议，并非该 commit 唯一的官方部署拓扑。

如果使用远程 Boat Computer 和对象存储，API、Worker 的 DATA_DIR 可以主要作为缓存和临时空间使用，通常不再需要所有实例共享一块用于 Home 的持久化磁盘。Docker 直接挂载 Home 的场景则需要另外考虑。

---

## 十五、本节课测试题

先独立思考每一道题，再对照本节末尾的答案与解析。

### 1. 用户发送一条只需要 LLM 回答的消息，是否一定会创建 Boat Sandbox？

- A. 一定会
- B. 不会，Computer 按需启动
- C. 只要 Bot 存在就会创建

### 2. Rakazo 默认多久开始进行空闲休眠检查？

- A. 5 分钟
- B. 10 分钟
- C. 2 小时

### 3. Boat 的原 Sandbox 已被删除，用户文件一定丢失吗？

- A. 一定丢失
- B. 只要数据库存在就完全不会丢失
- C. 可以从最近成功保存的 Home 恢复

### 4. 同一个 Team Computer 中的两个不同 Bot 能否同时使用计算机？

- A. 可以，分别持有执行租约
- B. 不可以，整台计算机只有一把 Run 锁
- C. 只有使用 Docker 才可以

### 5. Fencing Token 主要解决什么问题？

- A. 减少 LLM Token 消耗
- B. 拒绝已经失去权限的旧 Worker
- C. 压缩对象存储数据

### 6. Run 显示 completed，是否可以保证对象存储备份已经完成？

- A. 一定可以
- B. 不一定，源码存在回复后备份路径
- C. 对象存储从来不保存 Run 生成的文件

### 答案与解析

| 题号 | 答案 | 解析 |
|---|---|---|
| 1 | B | Run 中的 Computer 是 lazy provision，通常首次使用计算机工具时才启动。 |
| 2 | B | SANDBOX_IDLE_MS 默认是 10 分钟，Boat TTL 是独立的 2 小时机制。 |
| 3 | C | AgentHomeStore 独立于 Provider，但最近未成功保存的修改可能丢失。 |
| 4 | A | 执行租约的唯一键是 computerId + botId，应与计算机生命周期的全局操作区分。 |
| 5 | B | 新持有者具有新的 fence，旧 Worker 的受保护操作不能再通过条件校验。 |
| 6 | B | 特定情况下先提交回复，再执行持久化保存，后台任务负责兜底。 |

---

## 十六、下一课学习计划

第五课建议学习 **Rakazo 的上下文工程与 Memory 系统**，重点包括：

- Session、Thread、Run、Message 之间的关系。
- 历史消息如何重新组装为 Pi Agent 上下文。
- Context Window 与 Token 限制如何处理。
- Compaction 如何压缩历史对话。
- Memory 的读取、写入与检索。
- Agent 重启之后如何恢复对用户的理解。
- 文件持久化与长期记忆机制之间的区别。

这将回答之前关心的一个问题：Hermes 的上下文越来越长，需要频繁执行 `/new`，那么 Rakazo 是如何处理长期运行的 Agent 的？

**本课说明：**以上内容整理自第四课对固定 commit 实际源码、数据库 Schema、文档和测试文件的分析。为了便于学习，部分代码、时序图和状态转换图省略了计费、取消、维护及异常恢复的分支；生命周期模拟中的 ID 和版本号为示例。此次文档转换没有重新启动收费的 Boat 实例或重新执行仓库测试，因此动手实验展示的是源码支持的预期行为，而非已经实测的结果。

[上一篇：第 3 课](/rakazo/03-pi-agent.html) | [课程目录](/rakazo/) | [下一篇：第 5 课](/rakazo/05-context-memory.html)
