---
title: "第 11 课：生产部署、可观测性、成本与综合实践"
layout: default
permalink: /rakazo/11-production.html
---

# **第十一课：生产部署、可观测性与综合架构实践**

[上一篇：第 10 课](/rakazo/10-modular-monorepo.html) | [课程目录](/rakazo/)

> 源码版本：[`74b5350a`](https://github.com/elie222/rakazo/tree/74b5350a1f6db16e5d8b495fa7d510e21c377929)。建议学习：120 分钟。流程图和代码摘录省略部分异常/权限分支；实验用于独立测试环境。

前面十课已经了解了代码是如何运行的。

最后一课我们研究 Rakazo 如何作为一个真正的生产服务运行，以及你该如何利用这些设计开发自己的 Agent 平台。

## **11.1 生产部署架构**

<div class="rakazo-panel rakazo-topology">
  <div class="rakazo-card">
    <strong>Web / Desktop / Mobile</strong>
    <p>HTTPS Edge / Ingress → Web Server / Proxy</p>
  </div>
  <p class="rakazo-connector" aria-hidden="true">↓</p>
  <div class="rakazo-grid">
    <div class="rakazo-card"><strong>API Deployment</strong></div>
    <div class="rakazo-card"><strong>Worker Deployment</strong></div>
  </div>
  <p class="rakazo-connector">API 和 Worker 共享存储，并共同访问外部提供者</p>
  <div class="rakazo-grid">
    <div class="rakazo-card">
      <strong>PostgreSQL</strong>
      <p>数据、Jobs、Leases、Notify</p>
    </div>
    <div class="rakazo-card">
      <strong>Object Storage</strong>
      <p>文件、Artifacts、工作环境</p>
    </div>
  </div>
  <div class="rakazo-grid">
    <div class="rakazo-card"><strong>Model API</strong></div>
    <div class="rakazo-card"><strong>Boat Sandbox</strong></div>
    <div class="rakazo-card"><strong>MCP Server</strong></div>
  </div>
</div>

架构的重要特点是：

**PostgreSQL 同时承担业务数据库、任务队列、并发协调、租约和实时通知等职责。**

核心系统不要求必须另外运行 Redis、Kafka、RabbitMQ 等服务。

对于早期创业产品，这能极大降低基础设施的部署和运维复杂度。

## **11.2 Rakazo 官方部署源码及文档**

| 路径                                                                                                                                                    | 职责              |
| ----------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| [infra/compose/docker-compose.yml](https://github.com/elie222/rakazo/blob/74b5350a/infra/compose/docker-compose.yml?utm_source=chatgpt.com)           | Compose 部署      |
| [infra/compose/docker-compose.prod.yml](https://github.com/elie222/rakazo/blob/74b5350a/infra/compose/docker-compose.prod.yml?utm_source=chatgpt.com) | 生产 Compose 配置   |
| [docs/self-host-split.md](https://github.com/elie222/rakazo/blob/74b5350a/docs/self-host-split.md?utm_source=chatgpt.com)                             | 独立服务部署          |
| [docs/self-host-kubernetes.md](https://github.com/elie222/rakazo/blob/74b5350a/docs/self-host-kubernetes.md?utm_source=chatgpt.com)                   | k3s 部署          |
| [docs/examples/kubernetes](https://github.com/elie222/rakazo/tree/74b5350a/docs/examples/kubernetes?utm_source=chatgpt.com)                           | Kubernetes 配置示例 |
| [apps/api/src/index.ts](https://github.com/elie222/rakazo/blob/74b5350a/apps/api/src/index.ts?utm_source=chatgpt.com)                                 | API 启动入口        |
| [apps/worker/src/index.ts](https://github.com/elie222/rakazo/blob/74b5350a/apps/worker/src/index.ts?utm_source=chatgpt.com)                           | Worker 启动入口     |

值得注意的是，仓库中已经有 k3s 部署指南，不需要完全从零编写所有部署配置。

不过它的 Kubernetes 示例针对单节点专用集群，并不是高可用、多节点的通用生产方案。

## **11.3 API、Worker 是否必须同时扩容？**

不一定。

| 服务               | 扩容依据                      |
| ---------------- | ------------------------- |
| Web Server       | HTTP 并发、静态资源访问            |
| API              | 聊天请求数量、长连接、直接启动的 Run      |
| Worker           | Routine 数量、后台任务量、Run 恢复工作 |
| PostgreSQL       | 查询、事务、连接数、存储与 I/O         |
| Sandbox Provider | 同时使用 Computer 的任务数量       |

注意之前第二课和第六课讲过的架构：API 本身也可以执行用户聊天 Run，Worker 则主要负责调度、恢复和其他后台工作。

因此，不能简单地认为只有 Worker 才需要模型 API 的访问权限。

## **11.4 重要的生产配置**

参考：[docs/self-host-configuration.md](https://github.com/elie222/rakazo/blob/74b5350a/docs/self-host-configuration.md?utm_source=chatgpt.com)。

| 环境变量                          | 用途                 |
| ----------------------------- | ------------------ |
| `DATABASE_URL`                | 应用运行数据库连接          |
| `DATABASE_MIGRATION_URL`      | 数据库迁移账号            |
| `ENCRYPTION_KEY`              | 凭证及内容加密相关密钥        |
| `ENCRYPTION_MASTER_KEYS`      | 多版本主密钥配置           |
| `OBJECT_STORAGE_BUCKET`       | 对象存储               |
| `DATA_DIR`                    | 本地数据或缓存、暂存目录       |
| `GRAPHILE_WORKER_CONCURRENCY` | Graphile 交互工作池并发配置 |
| `ROUTINE_SANDBOX_IDLE_MS`     | Routine 沙箱空闲期限     |
| `LOG_LEVEL`                   | 日志级别               |
| `SIGNUPS_ENABLED`             | 公开注册开关             |

多实例部署时，尤其需要注意 API 与 Worker 使用兼容的加密配置、存储配置和 Provider 配置。

否则可能出现 API 创建的内容，Worker 却无法读取或解密的问题。

## **11.5 健康检查**

源码：

- [apps/api/src/http/health.ts](https://github.com/elie222/rakazo/blob/74b5350a/apps/api/src/http/health.ts?utm_source=chatgpt.com)
- [apps/worker/src/health.ts](https://github.com/elie222/rakazo/blob/74b5350a/apps/worker/src/health.ts?utm_source=chatgpt.com)

API 的健康检查分为：

| 接口                 | 职责                |
| ------------------ | ----------------- |
| `/health`          | Liveness，进程是否存活   |
| `/ready`           | Readiness，服务是否准备好 |
| `/internal/health` | 受控的内部诊断信息         |

Worker 不必对外开放一个 HTTP 服务。它通过健康状态文件记录 heartbeat、Reconciler 执行情况和 Job Host 状态。

在 k3s 中，应当区分：

- 进程是否需要重启。
- 服务是否应该接收新的流量。
- 数据库是否发生短暂不可用。

不能数据库稍微出现抖动，就让所有 Pod 反复重启。

## **11.6 如何定位 Agent 执行慢的问题？**

Rakazo 的日志和监控文档：

[docs/self-host-observability.md](https://github.com/elie222/rakazo/blob/74b5350a/docs/self-host-observability.md?utm_source=chatgpt.com)

假设从用户发送消息到 Agent 保存最终结果共耗时 15 秒。

我们需要将耗时拆开。

### 一次 Agent Run 的延迟拆解

以下时间仅为用于性能分析的模拟值，不是 Rakazo 实测结果。

<figure id="run-latency" class="rakazo-panel">
  <figcaption class="rakazo-caption">各阶段耗时，条形长度以最长阶段 5.5 秒为基准。</figcaption>
  <div class="rakazo-chart">
    <label><span>API 及认证</span><meter max="5.5" value="0.3"></meter><span>0.3 秒</span></label>
    <label><span>Run 认领</span><meter max="5.5" value="0.2"></meter><span>0.2 秒</span></label>
    <label><span>准备上下文</span><meter max="5.5" value="1.2"></meter><span>1.2 秒</span></label>
    <label><span>第一次模型响应</span><meter max="5.5" value="2.8"></meter><span>2.8 秒</span></label>
    <label class="rakazo-highlight"><span>沙箱启动</span><meter max="5.5" value="5.5"></meter><span>5.5 秒</span></label>
    <label><span>工具执行</span><meter max="5.5" value="2.2"></meter><span>2.2 秒</span></label>
    <label><span>最终模型响应</span><meter max="5.5" value="2.4"></meter><span>2.4 秒</span></label>
    <label><span>结果持久化</span><meter max="5.5" value="0.4"></meter><span>0.4 秒</span></label>
  </div>
  <p class="rakazo-total"><span>总计</span><strong>15.0 秒</strong></p>
</figure>

实际源码和日志中，有对应的观测事件：

- `run.first_response`：首次可见响应。
- `run.computer`：Run Attempt 的 Computer 使用情况。
- `computer.requested`：第一次请求 Computer。
- `computer.provisioned`：Computer 准备完成。
- `sandbox.start`：实际沙箱启动请求。
- `sandbox.wait`：等待 Sandbox 状态。
- `computer.suspended`：休眠完成。
- `routine.coalesced`：周期任务合并。
- `run.queue_recovered`：恢复等待执行的 Run。

如果你之前遇到 Hermes 启动需要十几秒的问题，这种分段分析能帮助你确定究竟是 Agent 进程、上下文加载、模型还是沙箱启动造成的。

## **11.7 根据任务负载估算沙箱成本**

为了进一步理解按需启动的意义，可以用下面的简化计算器估算总计算时间。

### Agent 沙箱计算量估算器

假设每月 30 天，用户全天独占沙箱作为对照。

<form id="sandbox-cost" class="rakazo-panel" data-rakazo-calculator="sandbox-cost">
  <div class="rakazo-grid rakazo-fields">
    <label>用户数量<input type="number" name="users" min="0" value="10000" required></label>
    <label>每用户每天执行次数<input type="number" name="runs" min="0" step="any" value="2" required></label>
    <label>使用沙箱的任务比例（%）<input type="number" name="share" min="0" max="100" step="any" value="40" required></label>
    <label>每次沙箱运行时长（分钟，含空闲）<input type="number" name="minutes" min="0" step="any" value="3" required></label>
  </div>
  <div class="rakazo-grid rakazo-metrics">
    <div class="rakazo-card rakazo-metric">
      <strong id="sandbox-always-label">全天保持运行</strong>
      <output name="always" aria-labelledby="sandbox-always-label">7,200,000</output>
      <span class="rakazo-caption">沙箱小时/月</span>
    </div>
    <div class="rakazo-card rakazo-metric">
      <strong id="sandbox-demand-label">按需启动</strong>
      <output name="onDemand" aria-labelledby="sandbox-demand-label">12,000</output>
      <span class="rakazo-caption">沙箱小时/月</span>
    </div>
    <div class="rakazo-card rakazo-metric">
      <strong id="sandbox-reduction-label">计算时间减少</strong>
      <output name="reduction" aria-labelledby="sandbox-reduction-label">99.83%</output>
    </div>
  </div>
  <div class="rakazo-chart rakazo-metrics" aria-label="每月沙箱小时对比">
    <label><span>全天运行</span><meter max="100" value="100" data-result="alwaysBar"></meter></label>
    <label class="rakazo-highlight"><span>按需运行</span><meter max="100" value="0.1667" data-result="onDemandBar"></meter></label>
  </div>
</form>

这只是理论计算量对比，不是 Boat 实际账单，也没有计入模型调用、存储、启动费、最低计费时间、并发复用和服务端常驻进程成本。

但它能说明 Rakazo 将 Agent Engine 从 Sandbox 中解耦的价值。

## **11.8 备份与恢复**

源码文档：[docs/self-host-backups.md](https://github.com/elie222/rakazo/blob/74b5350a/docs/self-host-backups.md?utm_source=chatgpt.com)。

至少需要考虑三部分：

<div class="rakazo-grid">
  <div class="rakazo-card rakazo-backup-card">
    <h4>数据库</h4>
    <p>用户、消息、任务和配置</p>
  </div>
  <div class="rakazo-card rakazo-backup-card">
    <h4>文件存储</h4>
    <p>Artifacts 和沙箱工作环境</p>
  </div>
  <div class="rakazo-card rakazo-backup-card">
    <h4>加密密钥</h4>
    <p>恢复凭证及加密内容</p>
  </div>
</div>

只备份 PostgreSQL 是不完整的。

尤其是丢失加密密钥后，即使数据库能够成功导入，也可能无法解密原来的用户内容和凭证。

应当将密钥安全地独立保存，而不是让同一份被盗备份同时包含数据和解密密钥。

## **11.9 最终综合实验：部署一个完整的测试环境**

### 毕业实战检查清单

<div id="graduation-checklist" class="rakazo-panel">
  <p><strong>完成进度</strong> <output>0/10</output></p>
  <progress aria-label="毕业实战检查清单完成进度" max="10" value="0"></progress>
  <ul class="rakazo-checklist">
    <li><label><input type="checkbox"> 在固定 commit 下启动 Rakazo 测试环境</label></li>
    <li><label><input type="checkbox"> 创建两个独立 Space 并验证权限</label></li>
    <li><label><input type="checkbox"> 配置模型 Provider 和 Sandbox Provider</label></li>
    <li><label><input type="checkbox"> 验证普通聊天及 Tool Calling</label></li>
    <li><label><input type="checkbox"> 创建每分钟运行的 Routine</label></li>
    <li><label><input type="checkbox"> 配置并调用一个测试 MCP Server</label></li>
    <li><label><input type="checkbox"> 关闭聊天客户端后观察 Run 是否继续</label></li>
    <li><label><input type="checkbox"> 停止 Worker 后验证任务恢复机制</label></li>
    <li><label><input type="checkbox"> 观察沙箱启动与空闲休眠</label></li>
    <li><label><input type="checkbox"> 备份数据库、文件和密钥并做恢复演练</label></li>
  </ul>
</div>

## 全部课程最终总结

学习完这 11 课之后，你应该能够从下面这张整体流程图理解 Rakazo 的核心架构。

```mermaid
flowchart TD
    U["用户 / 定时任务 / 外部事件"] --> A["认证与 Space 权限"]
    A --> Q["创建持久化 Run"]
    Q --> S["RunStarter 与执行租约"]
    S --> C["上下文组装与记忆检索"]
    C --> L["Pi Agent Loop"]
    L --> D{"是否调用工具"}
    D -->|是| T{"工具类型"}
    T --> M["MCP / OpenAPI Connector"]
    T --> B["按需启动 Sandbox"]
    T --> N["内置业务工具"]
    M --> R["Tool Result"]
    B --> R
    N --> R
    R --> L
    D -->|结束| F["Finalize Run"]
    F --> P[("PostgreSQL 状态和事件")]
    F --> V["记忆与文件保存"]
    F --> Y["主动消息交付"]
    P --> E["Realtime 同步"]
    E --> W["Web / Mobile"]
    Y --> W
    J["Reconciler 与后台 Jobs"] -.-> Q
    J -.-> Y
```

## **Rakazo 最值得学习的十个架构设计**

| 设计                 | 解决的问题       | 对你的参考价值 |
| ------------------ | ----------- | ------- |
| Agent 与 Sandbox 分离 | 沙箱成本、进程启动延迟 | 极高      |
| 持久化 Run Engine     | 中断与恢复       | 极高      |
| Lazy Computer      | 按需分配计算资源    | 极高      |
| Routine 调度系统       | 用户离线后的主动任务  | 极高      |
| PostgreSQL RLS     | 多租户隔离       | 极高      |
| Event + Cursor     | 前后端实时同步     | 高       |
| 统一工具接口             | 接入大量外部能力    | 高       |
| ExternalEffect     | 避免重复副作用     | 高       |
| Reconciler         | 后台系统可靠性     | 极高      |
| Monorepo 与模块约束     | 大型工程维护      | 高       |

如果你的最终目标是自主开发一个类似 Rakazo 的通用 AI Agent SaaS，我建议优先自己实现以下五个核心系统，而不是一开始就开发所有产品功能：

```
1. 多租户 Run Engine
2. Pi Agent 或其他 Agent Runtime
3. Sandbox Provider 管理
4. Routine 调度系统
5. Event Stream 与消息同步
```

上述五个系统稳定后，再逐步加入 Memory、MCP、Skills、团队权限、计费和其他业务能力。

**说明：** 11 课是我为你的学习目标设计的课程体系，并不是 Rakazo 官方课程数量。第七至第十一课已基于固定 commit 的实际源码及仓库文档进行核对。为了将剩余课程集中呈现，部分源码使用了简化片段，流程图也省略了特殊分支。我没有实际启动项目或执行上述测试。

学完这些课程，你就已经完成了 Rakazo 核心架构层面的第一轮源码学习，下一阶段更适合带着一个实际项目去修改、调试和验证代码。
