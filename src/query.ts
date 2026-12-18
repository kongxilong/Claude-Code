// biome-ignore-all assist/source/organizeImports: ANT-ONLY import markers must not be reordered
/**
 * ============================================================================
 *  【文件总览】src/query.ts —— Claude Code 的 Agent 主循环（Turn Loop）
 * ============================================================================
 *
 *  一句话定位：
 *  本文件是整个 Claude Code 的「推理执行引擎」。用户敲下回车提交一条消息后，
 *  代码最终会走到这里，进入一个不断重复的循环：
 *
 *      调模型 → 模型说"我要用工具" → 执行工具 → 把结果喂回模型 → 再调模型 → …
 *
 *  直到模型不再请求任何工具（直接给出最终答复），这一轮（turn）才算结束。
 *
 *  在整个仓库中的调用层级：
 *
 *      UI 层 (src/screens/REPL.tsx)
 *        └─> QueryEngine.submitMessage()              ← src/QueryEngine.ts
 *              └─> query()                           ← ★ 本文件 src/query.ts
 *                    ├─> deps.callModel(...)         ← src/services/api/claude.ts（真正发 HTTP 请求给模型）
 *                    ├─> runTools(...)               ← src/services/tools/toolOrchestration.ts（执行工具）
 *                    ├─> deps.autocompact(...)       ← src/services/compact/autoCompact.ts（上下文超长时自动压缩）
 *                    └─> handleStopHooks(...)        ← src/query/stopHooks.ts（Stop hook 拦截）
 *
 *  打个比方：如果 Claude Code 是一个"人"，那么
 *    - src/QueryEngine.ts 是「前额叶」：决定这轮要说什么、维护会话状态、对外产出 SDK 事件；
 *    - src/query.ts     是「脑干」：负责呼吸——也就是上面那条不停循环的反射弧。
 *
 * ---------------------------------------------------------------------------
 *  【本文件包含的东西】（就这么 5 个，别被 1700 行吓到）
 * ---------------------------------------------------------------------------
 *   1. query()                        唯一对外入口，被 QueryEngine 调用
 *   2. queryLoop()                    真正的循环体（占了文件 90% 的篇幅，内部函数）
 *   3. yieldMissingToolResultBlocks() 出错/中断时补齐 tool_result 的「补洞」工具
 *   4. isWithheldMaxOutputTokens()    判断某条错误要不要"暂时扣住不往外抛"
 *   5. QueryParams / State            query() 的入参类型 / 循环跨轮次携带的可变状态
 *
 * ---------------------------------------------------------------------------
 *  【为什么要用"生成器"这种写法？——Java 工程师最需要先跨过的一道坎】
 * ---------------------------------------------------------------------------
 *  query() 的签名是 `async function* query(...)`：它既 async 又 generator。
 *
 *  Java 里没有直接对应的东西，最接近的 mental model 是：
 *      「一个可以暂停的、边跑边往外吐元素的响应式流」
 *   ≈ Java 的  Iterator<T> + CompletableFuture + Reactor 的 Flux  三者合体。
 *
 *  为什么非要这么写？因为 AI 交互是**流式**的：模型是一个字一个字吐回来的。
 *  如果用 Java 常见的 "先收集完 List 再 return"，用户在屏幕上就要干等 30 秒
 *  才看到第一个字。而用生成器，每收到一小块就 `yield` 出去，UI 立刻能渲染。
 *
 *  关键语法（下面代码里会反复出现，先混个脸熟）：
 *
 *   ┌──────────────────────────────────────────────────────────────────────┐
 *   │ `yield x`        吐出一个值，函数在此"暂停"，下次被要值时从这行继续跑 │
 *   │                  ≈ Java 里没有；想象成 Flux 的 sink.next(x) 后让出   │
 *   │                                                                      │
 *   │ `yield* g()`    把另一个生成器的产出**原样透传**出去（委托）         │
 *   │                  ≈ 把内层 Flux 直接 flatMap 摊平到外层流里           │
 *   │                  （注意与 `yield x` 区别：yield 会包一层，yield* 不会）│
 *   │                                                                      │
 *   │ `for await (const m of gen)`                                         │
 *   │                  消费一个异步生成器。每次循环体执行前，会 await 到     │
 *   │                  下一个值；生成器 return 后循环自然结束               │
 *   │                  ≈ Java 的 for-each，但支持异步                       │
 *   │                                                                      │
 *   │ AsyncGenerator<T, TReturn>                                           │
 *   │                  返回类型。T = yield 出去的元素类型，                 │
 *   │                  TReturn = 函数最终 return 的值类型                   │
 *   │                  （对应本文件的 `Terminal`——循环是怎么结束的）        │
 *   └──────────────────────────────────────────────────────────────────────┘
 *
 *  所以 `query()` 的调用方长这样（在 QueryEngine 里）：
 *      for await (const event of query(params)) { ... 立刻渲染 ... }
 *  而 query() 内部则是一边流式收模型输出、一边 `yield` 给外面。
 *
 * ---------------------------------------------------------------------------
 *  【其它 TS 语法，Java 工程师视角速查】（按在本文件出现的频率排序）
 * ---------------------------------------------------------------------------
 *  - `feature('XXX')`  ：**编译期**常量，不是运行时 if！来自 `bun:bundle`。
 *                        打包时会被替换成 true/false，再被 tree-shaking 掉，
 *                        从而把整段代码从产物里彻底删掉（Dead Code Elimination）。
 *                        ≈ Java 里没有；近似 C 的 `#ifdef XXX`。
 *                        副作用：它只能用在 if/三元的条件位置，不能赋给变量再判断。
 *                        所以你会在本文件看到嵌套的 if 里套 feature() 这种写法，
 *                        那不是代码风格差，是 DCE 的硬性约束。
 *
 *  - `const { a, b } = obj`     解构赋值。≈ Java 的记录模式匹配（Java 21+），
 *                               但 TS 里是日常操作，随处可见。
 *
 *  - `?.` 可选链：`a?.b?.c` ≈ Java 的 `a != null && a.b != null ? a.b.c : null`
 *  - `??` 空值合并：`a ?? b` 只在 a 是 null/undefined 时用 b。
 *                   ⚠️ 与 Java 的 `||` 不同：`0` 和 `''` 不会被 `??` 替换掉。
 *  - `!`  非空断言：`x!.foo` = "我保证 x 不是 null，编译器别管了"。
 *                   ≈ Java 的 `(Foo) x` 强转，运行时不做检查，骗编译器而已。
 *  - `x ??= v` / `x ||= v` / `x &&= v`  逻辑赋值运算符。
 *
 *  - 类型标注在**后面**：`let n: number`、`function f(a: string): void`
 *    （Java 是 `int n`、`void f(String a)`，正好反过来，初期最容易看串）
 *
 *  - `type X = { a: string; b?: number }` 结构化类型。
 *    ≈ Java 的 record/class，但**按结构匹配（鸭子类型）**，不需要 implements。
 *    `b?: number` 表示 b 可选，等价于 `number | undefined`。
 *    `[k: string]: string` 是索引签名 ≈ `Map<String,String>` 的写法。
 *
 *  - `a | b` 联合类型 ≈ Java 的 sealed interface 的两个实现，但轻量得多。
 *  - `msg is AssistantMessage` 类型谓词：返回 boolean 的函数，但能**收窄**类型。
 *    一旦 if 进去，编译器就知道 msg 是 AssistantMessage 了。
 *    ≈ Java 的 `if (o instanceof Foo f) { ... }`（Java 16+ 的模式匹配）。
 *
 *  - `{ ...obj, a: 1 }` 展开。≈ Java 没有；想象成 new 一个副本并覆盖某字段。
 *    本文件里 `state = { ...state, turnCount: n }` 是核心手法——
 *    **不可变更新**：不修改原对象，而是复制一份新的。好处是旧快照不会被人偷偷改掉。
 *
 *  - `.at(-1)` 取最后一个元素（负索引，Java 的 list.get(size-1) 没有这语法糖）
 *  - `.filter(c => c.type === 'tool_use')`  ≈ stream().filter(...)
 *  - `void someAsyncFn()`  = 明确表示"我知道它返回 Promise，但我故意不 await"。
 *    即「发射后不管」≈ Java 的 executor.submit(...) 但不 get()。
 *
 *  - `using x = getResource()`  TC39 显式资源管理（很新的语法）。
 *    ≈ Java 的 try-with-resources，作用域结束时自动调用 dispose()。
 *    本文件的 `using pendingMemoryPrefetch = ...` 就是这个用法。
 *
 * ---------------------------------------------------------------------------
 *  【一句话理解本文件的核心难点】
 * ---------------------------------------------------------------------------
 *  这个文件之所以长，不是因为逻辑复杂，而是因为**它要为各种"意外"兜底**：
 *  上下文超长了怎么办（snip/microcompact/collapse/autocompact 四级瘦身）、
 *  模型输出被 max_tokens 截断了怎么办（提高上限重试 / 注入"接着说"提示）、
 *  用户 Ctrl+C 了怎么办（补齐缺失的 tool_result，否则 API 会报格式错）、
 *  主模型挂了怎么办（切 fallbackModel 重跑）。
 *  主干逻辑其实只有「调模型 → 执行工具 → 再调模型」这一句，其余全是容错。
 * ============================================================================
 */
import type {
  ToolResultBlockParam,
  ToolUseBlock,
} from '@anthropic-ai/sdk/resources/index.mjs'
import type { CanUseToolFn } from './hooks/useCanUseTool.js'
import { FallbackTriggeredError } from './services/api/withRetry.js'
import {
  calculateTokenWarningState,
  isAutoCompactEnabled,
  type AutoCompactTrackingState,
} from './services/compact/autoCompact.js'
import { buildPostCompactMessages } from './services/compact/compact.js'
/* eslint-disable @typescript-eslint/no-require-imports */
const reactiveCompact = feature('REACTIVE_COMPACT')
  ? (require('./services/compact/reactiveCompact.js') as typeof import('./services/compact/reactiveCompact.js'))
  : null
const contextCollapse = feature('CONTEXT_COLLAPSE')
  ? (require('./services/contextCollapse/index.js') as typeof import('./services/contextCollapse/index.js'))
  : null
/* eslint-enable @typescript-eslint/no-require-imports */
import {
  logEvent,
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
} from 'src/services/analytics/index.js'
import { ImageSizeError } from './utils/imageValidation.js'
import { ImageResizeError } from './utils/imageResizer.js'
import { findToolByName, type ToolUseContext } from './Tool.js'
import { asSystemPrompt, type SystemPrompt } from './utils/systemPromptType.js'
import type {
  AssistantMessage,
  AttachmentMessage,
  Message,
  RequestStartEvent,
  StreamEvent,
  ToolUseSummaryMessage,
  UserMessage,
  TombstoneMessage,
} from './types/message.js'
import { logError } from './utils/log.js'
import {
  PROMPT_TOO_LONG_ERROR_MESSAGE,
  isPromptTooLongMessage,
} from './services/api/errors.js'
import { logAntError, logForDebugging } from './utils/debug.js'
import {
  createUserMessage,
  createUserInterruptionMessage,
  normalizeMessagesForAPI,
  createSystemMessage,
  createAssistantAPIErrorMessage,
  getMessagesAfterCompactBoundary,
  createToolUseSummaryMessage,
  createMicrocompactBoundaryMessage,
  stripSignatureBlocks,
} from './utils/messages.js'
import { generateToolUseSummary } from './services/toolUseSummary/toolUseSummaryGenerator.js'
import { prependUserContext, appendSystemContext } from './utils/api.js'
import {
  createAttachmentMessage,
  filterDuplicateMemoryAttachments,
  getAttachmentMessages,
  startRelevantMemoryPrefetch,
} from './utils/attachments.js'
/* eslint-disable @typescript-eslint/no-require-imports */
const skillPrefetch = feature('EXPERIMENTAL_SKILL_SEARCH')
  ? (require('./services/skillSearch/prefetch.js') as typeof import('./services/skillSearch/prefetch.js'))
  : null
const jobClassifier = feature('TEMPLATES')
  ? (require('./jobs/classifier.js') as typeof import('./jobs/classifier.js'))
  : null
/* eslint-enable @typescript-eslint/no-require-imports */
import {
  remove as removeFromQueue,
  getCommandsByMaxPriority,
  isSlashCommand,
} from './utils/messageQueueManager.js'
import { notifyCommandLifecycle } from './utils/commandLifecycle.js'
import { headlessProfilerCheckpoint } from './utils/headlessProfiler.js'
import {
  getRuntimeMainLoopModel,
  renderModelName,
} from './utils/model/model.js'
import {
  doesMostRecentAssistantMessageExceed200k,
  finalContextTokensFromLastResponse,
  tokenCountWithEstimation,
} from './utils/tokens.js'
import { ESCALATED_MAX_TOKENS } from './utils/context.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from './services/analytics/growthbook.js'
import { SLEEP_TOOL_NAME } from './tools/SleepTool/prompt.js'
import { executePostSamplingHooks } from './utils/hooks/postSamplingHooks.js'
import { executeStopFailureHooks } from './utils/hooks.js'
import type { QuerySource } from './constants/querySource.js'
import { createDumpPromptsFetch } from './services/api/dumpPrompts.js'
import { StreamingToolExecutor } from './services/tools/StreamingToolExecutor.js'
import { queryCheckpoint } from './utils/queryProfiler.js'
import { runTools } from './services/tools/toolOrchestration.js'
import { applyToolResultBudget } from './utils/toolResultStorage.js'
import { recordContentReplacement } from './utils/sessionStorage.js'
import { handleStopHooks } from './query/stopHooks.js'
import { buildQueryConfig } from './query/config.js'
import { productionDeps, type QueryDeps } from './query/deps.js'
import type { Terminal, Continue } from './query/transitions.js'
import { feature } from 'bun:bundle'
import {
  getCurrentTurnTokenBudget,
  getTurnOutputTokens,
  incrementBudgetContinuationCount,
} from './bootstrap/state.js'
import { createBudgetTracker, checkTokenBudget } from './query/tokenBudget.js'
import { count } from './utils/array.js'

/* eslint-disable @typescript-eslint/no-require-imports */
const snipModule = feature('HISTORY_SNIP')
  ? (require('./services/compact/snipCompact.js') as typeof import('./services/compact/snipCompact.js'))
  : null
const taskSummaryModule = feature('BG_SESSIONS')
  ? (require('./utils/taskSummary.js') as typeof import('./utils/taskSummary.js'))
  : null
/* eslint-enable @typescript-eslint/no-require-imports */

/**
 * 【补洞工具】为「只有 tool_use、没有 tool_result」的孤儿消息补齐结果块。
 *
 * 为什么需要它？
 * Anthropic API 有一条硬性格式约束：**每一个 tool_use 块，都必须有配对的 tool_result 块**，
 * 否则下次请求会直接 400 报错（就像数据库里外键约束没满足）。
 *
 * 而以下几种情况会破坏这个配对关系：
 *   - 用户在模型输出 tool_use 之后、工具执行之前按了 Ctrl+C（中断）
 *   - 主模型挂了，要切 fallbackModel 重跑（旧的那批 tool_use 就作废了）
 *   - 流式中途抛了未预期的异常
 * 这时如果不补，会话历史里就留着"悬空"的 tool_use，后续请求必炸。
 * 本函数就是给每个悬空的 tool_use 补一个 `is_error: true` 的 tool_result，
 * 让历史重新合法——相当于"把话说完，哪怕说的是'这事没干成'"。
 *
 * 关于语法：注意这是 `function*`（普通生成器），不是 `async function*`。
 * 因为它内部没有任何 await，只是同步地遍历 + yield。
 * 调用方统一用 `yield* yieldMissingToolResultBlocks(...)` 把产出透传给外层。
 *
 * @param assistantMessages 本轮已经产出的所有 assistant 消息（里面可能含孤儿 tool_use）
 * @param errorMessage      填进 tool_result 里的错误文案（会展示给用户 / 回传给模型）
 */
function* yieldMissingToolResultBlocks(
  assistantMessages: AssistantMessage[],
  errorMessage: string,
) {
  for (const assistantMessage of assistantMessages) {
    // Extract all tool use blocks from this assistant message
    // 语法点：`content.filter(...) as ToolUseBlock[]`
    //   filter 的返回值类型仍是宽泛的 ContentBlock 联合类型，
    //   光靠 c.type === 'tool_use' 这个判断，TS 编译器还不足以自动收窄类型，
    //   所以末尾要用 `as` 断言一下（等价于 Java 的强制类型转换）。
    const toolUseBlocks = assistantMessage.message.content.filter(
      content => content.type === 'tool_use',
    ) as ToolUseBlock[]

    // Emit an interruption message for each tool use
    for (const toolUse of toolUseBlocks) {
      yield createUserMessage({
        content: [
          {
            type: 'tool_result',
            content: errorMessage,
            is_error: true,
            tool_use_id: toolUse.id,
          },
        ],
        toolUseResult: errorMessage,
        sourceToolAssistantUUID: assistantMessage.uuid,
      })
    }
  }
}

/**
 * The rules of thinking are lengthy and fortuitous. They require plenty of thinking
 * of most long duration and deep meditation for a wizard to wrap one's noggin around.
 *
 * The rules follow:
 * 1. A message that contains a thinking or redacted_thinking block must be part of a query whose max_thinking_length > 0
 * 2. A thinking block may not be the last message in a block
 * 3. Thinking blocks must be preserved for the duration of an assistant trajectory (a single turn, or if that turn includes a tool_use block then also its subsequent tool_result and the following assistant message)
 *
 * Heed these rules well, young wizard. For they are the rules of thinking, and
 * the rules of thinking are the rules of the universe. If ye does not heed these
 * rules, ye will be punished with an entire day of debugging and hair pulling.
 */
const MAX_OUTPUT_TOKENS_RECOVERY_LIMIT = 3

/**
 * Is this a max_output_tokens error message? If so, the streaming loop should
 * withhold it from SDK callers until we know whether the recovery loop can
 * continue. Yielding early leaks an intermediate error to SDK callers (e.g.
 * cowork/desktop) that terminate the session on any `error` field — the
 * recovery loop keeps running but nobody is listening.
 *
 * Mirrors reactiveCompact.isWithheldPromptTooLong.
 */
function isWithheldMaxOutputTokens(
  msg: Message | StreamEvent | undefined,
): msg is AssistantMessage {
  return msg?.type === 'assistant' && msg.apiError === 'max_output_tokens'
}

/**
 * query() 的入参。**整个 Agent 主循环的全部输入都装在这一个对象里**。
 *
 * 设计上刻意分成两类，理解这个划分对读懂 queryLoop 很关键：
 *   - 只读参数（messages / systemPrompt / userContext / canUseTool / querySource 等）：
 *     自始至终不变。它们在 queryLoop 开头被一次性解构出来，之后绝不重新赋值。
 *   - 可变状态（turnCount / autoCompactTracking / maxOutputTokensOverride 等）：
 *     每轮都在变，单独抽到下面的 `State` 类型里，靠 `state = { ... }` 整体替换。
 *
 * 为什么要分？因为循环体会在 7 个不同的地方 `continue`（继续下一轮），
 * 如果状态是一堆散落的 let 变量，每个 continue 前都得写 9 行赋值，极易漏。
 * 收敛成一个 State 对象后，每个 continue 前只需 `state = { ...state, 改的字段 }` 一行。
 *
 * 语法点：`fallbackModel?: string` 里的 `?` 表示该字段可选（可能不存在），
 * 读出来时类型是 `string | undefined`。≈ Java 的 Optional 但更轻量，是编译期概念。
 */
export type QueryParams = {
  messages: Message[]
  systemPrompt: SystemPrompt
  userContext: { [k: string]: string }  // 这行代码是 TypeScript 中定义对象类型的语法，意思是：userContext 是一个对象，它的键（key）是字符串，值（value）也是字符串。
  systemContext: { [k: string]: string }
  canUseTool: CanUseToolFn
  toolUseContext: ToolUseContext
  fallbackModel?: string
  querySource: QuerySource
  maxOutputTokensOverride?: number
  maxTurns?: number
  skipCacheWrite?: boolean
  // API task_budget (output_config.task_budget, beta task-budgets-2026-03-13).
  // Distinct from the tokenBudget +500k auto-continue feature. `total` is the
  // budget for the whole agentic turn; `remaining` is computed per iteration
  // from cumulative API usage. See configureTaskBudgetParams in claude.ts.
  taskBudget?: { total: number }
  deps?: QueryDeps
}

// -- query loop state

// Mutable state carried between loop iterations
type State = {
  messages: Message[]
  toolUseContext: ToolUseContext
  autoCompactTracking: AutoCompactTrackingState | undefined
  maxOutputTokensRecoveryCount: number
  hasAttemptedReactiveCompact: boolean
  maxOutputTokensOverride: number | undefined
  pendingToolUseSummary: Promise<ToolUseSummaryMessage | null> | undefined
  stopHookActive: boolean | undefined
  turnCount: number
  // Why the previous iteration continued. Undefined on first iteration.
  // Lets tests assert recovery paths fired without inspecting message contents.
  transition: Continue | undefined
}

/**
 * 【对外唯一入口】跑完一整个 Agent 轮次（turn）。
 *
 * 职责其实很薄——它只是一层"收尾外壳"，真正 1500 行的循环体在下面的 queryLoop() 里。
 * 它自己只多干一件事：确保**被消费掉的排队命令**在循环正常结束后被标记为 completed。
 *
 * 这里有个很精妙的生成器语义细节（Java 工程师务必注意，这是个真实踩过的坑）：
 *
 *     const terminal = yield* queryLoop(...)      ← 委托给内层生成器
 *     for (const uuid of consumedCommandUuids) {  ← 只有"正常走到这"才会执行
 *
 * 因为生成器的三种退出方式行为不同：
 *   1. queryLoop 正常 return  → 会执行到下面的 for 循环 ✅ 命令标记 completed
 *   2. queryLoop 内部抛异常    → 异常直接穿透 yield* 往外冒，下面的 for 被跳过 ❌
 *   3. 外部调用 .return()      → 两个生成器一起被关闭，下面的 for 也被跳过 ❌
 *
 * 这正是想要的效果：命令「已开始但没完成」和「已完成」必须能区分开，
 * 否则 UI 上的命令会永远卡在 spinning 状态。
 *
 * 语法点：返回类型 `AsyncGenerator<StreamEvent | RequestStartEvent | ... , Terminal>`
 *   - 第一个泛型参数是一长串 `A | B | C` 联合类型 = yield 出去的元素可能是其中任意一种
 *   - 第二个泛型参数 Terminal = 函数最终 return 的值，表示「这个循环是怎么结束的」
 *     （正常完成 / 用户中断 / 超长被阻断 / 达到最大轮数 / 出错 …）
 *   调用方既能在 for-await 里逐个拿到流式事件，又能在结束后知道终止原因。
 */
export async function* query(
  params: QueryParams,
): AsyncGenerator<
  | StreamEvent
  | RequestStartEvent
  | Message
  | TombstoneMessage
  | ToolUseSummaryMessage,
  Terminal
> {
  // // 记录本轮消耗过的命令 UUID
  const consumedCommandUuids: string[] = []
  /**
   * // 委托给 queryLoop 执行
  // queryLoop 产出的所有事件会直接透传给 query 的调用者
  // 当 queryLoop 正常 return 时，拿到 terminal
  yield* 不是“yield 后面加个 *”，它是一个独立语法：委托给另一个迭代器/生成器。
  它做了三件事：
把 queryLoop 产生的所有值继续向外产出
也就是说，调用 query() 的人，会依次收到 queryLoop 里 yield 出来的：
StreamEvent
RequestStartEvent
Message
TombstoneMessage
ToolUseSummaryMessage
等待 queryLoop 执行结束
当 queryLoop 执行到 return terminal 时，这个 terminal 值会被赋给左边的 const terminal。
继续执行后面的代码
拿到 terminal 后，才进入下面的 for 循环，通知所有命令已完成。
   */
  const terminal = yield* queryLoop(params, consumedCommandUuids)
  // Only reached if queryLoop returned normally. Skipped on throw (error
  // propagates through yield*) and on .return() (Return completion closes
  // both generators). This gives the same asymmetric started-without-completed
  // signal as print.ts's drainCommandQueue when the turn fails.
  // 只有 queryLoop 正常结束才会走到这里
  // 如果 queryLoop 抛异常，异常会直接透传出去
  // 如果外部调用了 .return()，也不会走到这里
  for (const uuid of consumedCommandUuids) {
    notifyCommandLifecycle(uuid, 'completed')
  }
   // 最终把 terminal 返回给调用者
  return terminal
}

/**
 * 【真正的循环体】Agent 主循环。整个 Claude Code 的心脏，占了本文件 90% 篇幅。
 *
 * ============================================================================
 *                     主循环骨架（先背下来，再看代码）
 * ============================================================================
 *
 *   while (true) {                              ← 无限循环，靠 continue / return 控制
 *
 *     ┌─ 阶段 0：轮次初始化 ────────────────────────────────────────────┐
 *     │ 解构出本轮状态；开启技能预取；递增 queryChain 追踪 ID             │
 *     └───────────────────────────────────────────────────────────────┘
 *                              │
 *     ┌─ 阶段 1：上下文瘦身（四级，从轻到重，依次尝试）────────────────┐
 *     │ ① snip        剪掉历史里最老的若干轮（最轻量）                  │
 *     │ ② microcompact 把超大的单条工具结果替换成占位符                 │
 *     │ ③ collapse    把多轮折叠成摘要（保留粒度，比 compact 好）        │
 *     │ ④ autocompact 兜底：把整段历史压缩成一段摘要（最重，会丢细节）   │
 *     │ 顺序很讲究：轻的先做，够了就不做重的——能保留多少细节就保留多少。│
 *     └───────────────────────────────────────────────────────────────┘
 *                              │
 *     ┌─ 阶段 2：硬阻断检查 ──────────────────────────────────────────┐
 *     │ 若上下文已经撑爆且自动压缩被关掉，直接报错退出，                 │
 *     │ 把 token 空间留给用户手动 /compact。                            │
 *     └───────────────────────────────────────────────────────────────┘
 *                              │
 *     ┌─ 阶段 3：调用模型 + 流式消费（本文件最核心的一段）─────────────┐
 *     │ for await (const message of deps.callModel(...)) {              │
 *     │     · 边收边 yield 给 UI（流式渲染的关键，就在这里）            │
 *     │     · 顺手收集 tool_use 块 → 记到 toolUseBlocks，并置           │
 *     │       needsFollowUp = true（这是**唯一的循环继续信号**）         │
 *     │     · 可恢复的错误（超长/超媒体/超输出）先**扣住不 yield**，     │
 *     │       交给后面的恢复逻辑处理，处理不了才抛给用户                │
 *     │     · 若主模型挂了 → 切 fallbackModel，continue 重跑本轮        │
 *     │ }                                                              │
 *     └───────────────────────────────────────────────────────────────┘
 *                              │
 *     ┌─ 阶段 4：流式中断处理 ────────────────────────────────────────┐
 *     │ 用户在模型吐字过程中按了 Ctrl+C：补齐 tool_result，收尾退出。    │
 *     └───────────────────────────────────────────────────────────────┘
 *                              │
 *              ┌───────────────┴───────────────┐
 *              │                               │
 *   needsFollowUp === false            needsFollowUp === true
 *   （模型没要工具 → 这轮该收尾了）      （模型要了工具 → 得去执行）
 *              │                               │
 *     ┌────────▼─────────────────┐    ┌─────────▼──────────────────┐
 *     │ 阶段 5：收尾            │    │ 阶段 6：执行工具            │
 *     │ · 413 超长 → 尝试恢复   │    │ runTools(...) 逐个执行，     │
 *     │ · 超 token → 提升上限   │    │ 结果塞进 toolResults        │
 *     │   重试 / 注入"接着说"   │    └─────────┬──────────────────┘
 *     │ · Stop hook 拦截        │              │
 *     │ · token budget 续写     │    ┌─────────▼──────────────────┐
 *     │ · 都没有 → return 完成  │    │ 阶段 7：中断/防继续检查     │
 *     └────────────────────────┘    └─────────┬──────────────────┘
 *                                             │
 *     ┌─ 阶段 8：附件注入 ──────────────────────────────────────────┐
 *     │ 排队的用户消息 / 后台任务通知 / 记忆文件 / 技能建议，        │
 *     │ 都在这时作为 attachment 塞进下一轮的上下文。                 │
 *     └───────────────────────────────────────────────────────────────┘
 *                              │
 *     ┌─ 阶段 9：装配下一轮 ────────────────────────────────────────┐
 *     │ state = { ...历史, ...本轮assistant回复, ...toolResults }     │
 *     │ continue  → 回到 while(true) 顶部，进入下一轮                │
 *     └───────────────────────────────────────────────────────────────┘
 *
 * ============================================================================
 *                          读这份代码时的 4 个要点
 * ============================================================================
 *
 * ① 循环怎么退出？
 *    只有两条路。要么走到 `return { reason: ... }`（各种终止原因），
 *    要么 needsFollowUp 为 false 走到阶段 5 的 `return { reason: 'completed' }`。
 *    **没有任何 break**——看到 while(true) 别慌，找 return 就行。
 *
 * ② `continue` 不等于"跳过"。
 *    本函数里 continue 前必然伴随着 `state = { ... }` 的整体替换，
 *    所以是「带着新状态进入下一轮」，而不是「什么都不做再来一次」。
 *
 * ③ 为什么大量状态不直接用 let 变量？
 *    见上面 State 类型的说明——为了 7 个 continue 站点都不会漏掉某个字段。
 *
 * ④ 为什么到处是 `feature('XXX')`？
 *    编译期开关（见文件头）。读代码时可以先把它当成 `true` 忽略掉，
 *    这样能少看掉一半的分支，主干逻辑会清晰很多。
 */
/*
async function：异步函数，返回一个 Promise，函数内部可以用 await。
function*：生成器函数，返回一个 Generator，可以用 yield 逐步产出值。
async function*：异步生成器函数，返回 AsyncGenerator。
它既可以 await，也可以 yield。
调用者可以用 for await ... of 循环消费它。
// 定义一个异步生成器函数 queryLoop
// 它会逐步产出 StreamEvent、RequestStartEvent、Message 等事件
// 最终结束时返回一个 Terminal 值


AsyncGenerator<T, TReturn, TNext> 表示一个异步生成器：
T：每次 yield 产出的值类型；
TReturn：最终 return 时的返回值类型；
TNext：调用者通过 next(value) 传回的值类型。

| 是 TypeScript 的 联合类型，类似 Java 里的：可以理解为：这个值可能是其中任意一种类型。

AsyncGenerator 是什么
这是 TypeScript 的 返回值类型注解。

*/
async function* queryLoop(
  params: QueryParams,  // 查询参数，包含系统提示词、上下文、最大轮数等
  consumedCommandUuids: string[],  // 已经消费过的命令 UUID 列表，用于避免重复处理
): AsyncGenerator<
  | StreamEvent  // 流式事件
  | RequestStartEvent   // 请求开始事件
  | Message  // 普通消息
  | TombstoneMessage  //  tombstone 消息，通常表示某条消息已被移除或失效
  | ToolUseSummaryMessage,  // 工具调用摘要消息
  Terminal   // 循环结束时的返回值类型
> {
  // Immutable params — never reassigned during the query loop.
  /**
   * const { systemPrompt, ... } = params 是什么
这是 对象解构赋值。等价于
const systemPrompt = params.systemPrompt;
const userContext = params.userContext;
const systemContext = params.systemContext;
// ...
   */
  const {
    systemPrompt,         // 系统提示词
    userContext,          // 用户上下文
    systemContext,        // 系统上下文
    canUseTool,           // 是否允许使用工具
    fallbackModel,        // 降级/兜底模型
    querySource,          // 查询来源
    maxTurns,             // 最大对话轮数
    skipCacheWrite,       // 是否跳过缓存写入
  } = params
  /**
   * ??意思是：
如果 params.deps 是 null 或 undefined，就用 productionDeps()；
否则就用 params.deps。
和 || 不同：
a || b：只要 a 是 falsy，比如 0、""、false、null、undefined，都会用 b；
a ?? b：只有 a 是 null 或 undefined 时才用 b。

undefined 表示“这个变量已经声明了，但还没有赋值”。
TypeScript/JavaScript 里有两个空值：
表格
值	含义
null	显式表示“没有值”
undefined	变量未赋值、对象属性不存在、函数没返回值
比如：
ts

编辑
let x: string | undefined;
// 此时 x 的值就是 undefined
Java 里更接近 null，但 TS 把 null 和 undefined 分得更细。
   */
  // 如果 params.deps 存在，就使用它；否则使用默认的生产环境依赖
  // ?? 是空值合并运算符，只在左侧为 null 或 undefined 时才取右侧值
  const deps = params.deps ?? productionDeps()

  // Mutable cross-iteration state. The loop body destructures this at the top
  // of each iteration so reads stay bare-name (`messages`, `toolUseContext`).
  // Continue sites write `state = { ... }` instead of 9 separate assignments.
  // 可变状态对象，保存跨轮次的运行时状态
  // 每次循环开始时会对它解构，这样可以直接使用 messages、toolUseContext 等变量名
  // 更新状态时通常用 state = { ...state, xxx } 的方式整体替换，而不是逐个字段赋值
  let state: State = {
    messages: params.messages,                        // 当前对话消息列表
    toolUseContext: params.toolUseContext,            // 工具调用上下文
    maxOutputTokensOverride: params.maxOutputTokensOverride, // 最大输出 token 覆盖值
    autoCompactTracking: undefined,                   // 自动压缩追踪信息，初始为空
    stopHookActive: undefined,                        // 停止钩子是否激活，初始为空
    maxOutputTokensRecoveryCount: 0,                  // 最大输出 token 恢复重试次数
    hasAttemptedReactiveCompact: false,               // 是否已经尝试过响应式压缩
    turnCount: 1,                                     // 当前对话轮数，从 1 开始
    pendingToolUseSummary: undefined,                 // 待发送的工具调用摘要，初始为空
    transition: undefined,                            // 状态转移信息，初始为空
  }
  /**
   * feature('TOKEN_BUDGET') 是什么
这通常是一个 特性开关 / Feature Flag 函数。
ts
const budgetTracker = feature('TOKEN_BUDGET') ? createBudgetTracker() : null
意思是：
如果 TOKEN_BUDGET 这个功能开关打开了，就创建 budgetTracker；
否则 budgetTracker 为 null。
   */
  // 如果 TOKEN_BUDGET 特性开关开启，则创建 token 预算追踪器；否则为 null
  // feature() 通常是一个 Feature Flag 工具，用于灰度发布或环境配置
  const budgetTracker = feature('TOKEN_BUDGET') ? createBudgetTracker() : null

  // task_budget.remaining tracking across compaction boundaries. Undefined
  // until first compact fires — while context is uncompacted the server can
  // see the full history and handles the countdown from {total} itself (see
  // api/api/sampling/prompt/renderer.py:292). After a compact, the server sees
  // only the summary and would under-count spend; remaining tells it the
  // pre-compact final window that got summarized away. Cumulative across
  // multiple compacts: each subtracts the final context at that compact's
  // trigger point. Loop-local (not on State) to avoid touching the 7 continue
  // sites.
  let taskBudgetRemaining: number | undefined = undefined

  // Snapshot immutable env/statsig/session state once at entry. See QueryConfig
  // for what's included and why feature() gates are intentionally excluded.
  const config = buildQueryConfig()

  // Fired once per user turn — the prompt is invariant across loop iterations,
  // so per-iteration firing would ask sideQuery the same question N times.
  // Consume point polls settledAt (never blocks). `using` disposes on all
  // generator exit paths — see MemoryPrefetch for dispose/telemetry semantics.
  using pendingMemoryPrefetch = startRelevantMemoryPrefetch(
    state.messages,
    state.toolUseContext,
  )

  // eslint-disable-next-line no-constant-condition
  while (true) {
    // ▼▼▼ 阶段 0：轮次初始化 ▼▼▼
    // Destructure state at the top of each iteration. toolUseContext alone
    // is reassigned within an iteration (queryTracking, messages updates);
    // the rest are read-only between continue sites.
    let { toolUseContext } = state
    const {
      messages,
      autoCompactTracking,
      maxOutputTokensRecoveryCount,
      hasAttemptedReactiveCompact,
      maxOutputTokensOverride,
      pendingToolUseSummary,
      stopHookActive,
      turnCount,
    } = state

    // Skill discovery prefetch — per-iteration (uses findWritePivot guard
    // that returns early on non-write iterations). Discovery runs while the
    // model streams and tools execute; awaited post-tools alongside the
    // memory prefetch consume. Replaces the blocking assistant_turn path
    // that ran inside getAttachmentMessages (97% of those calls found
    // nothing in prod). Turn-0 user-input discovery still blocks in
    // userInputAttachments — that's the one signal where there's no prior
    // work to hide under.
    // 可选链调用：如果 skillPrefetch 是 null 或 undefined，就不再继续调用，直接返回 undefined
    const pendingSkillPrefetch = skillPrefetch?.startSkillDiscoveryPrefetch(
      null,
      messages,
      toolUseContext,
    )

    /**
     * 当前 async function* 函数执行到这里时，会向调用者发出一个事件，事件内容是：
     { type: 'stream_request_start' }
     */
    yield { type: 'stream_request_start' }

    queryCheckpoint('query_fn_entry')

    // Record query start for headless latency tracking (skip for subagents)
    if (!toolUseContext.agentId) {
      headlessProfilerCheckpoint('query_started')
    }

    // Initialize or increment query chain tracking
    const queryTracking = toolUseContext.queryTracking
      ? {
          chainId: toolUseContext.queryTracking.chainId,
          depth: toolUseContext.queryTracking.depth + 1,
        }
      : {
          chainId: deps.uuid(),
          depth: 0,
        }

    const queryChainIdForAnalytics =
      queryTracking.chainId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS

    /**
     * 这里的 ...toolUseContext 是 JavaScript/TypeScript 里的 对象展开语法。
    toolUseContext = {
      ...toolUseContext,
      queryTracking,
    }
    它的意思是：创建一个新对象，先复制 toolUseContext 原有的所有属性，然后加上（或覆盖）queryTracking 这个属性。
    等价于：
    toolUseContext = Object.assign({}, toolUseContext, { queryTracking })
    或者展开写：

    toolUseContext = {
      a: toolUseContext.a,
      b: toolUseContext.b,
      c: toolUseContext.c,
      // ... 原有所有属性
      queryTracking: queryTracking,   // 新增或覆盖
    }
    为什么要这么写
    这是一种 不可变更新 的写法。它不会直接修改原对象，而是生成一个新对象再赋值回去。好处是：
    如果有其他地方还持有旧对象的引用，不会被意外影响；
    方便做状态快照、回滚、调试；
    在 React、Redux、生成器状态机等场景里非常常见。
     */
    toolUseContext = {
      ...toolUseContext,
      queryTracking,
    }

    // ▼▼▼ 阶段 1：上下文瘦身（snip → microcompact → collapse → autocompact，由轻到重依次尝试）▼▼▼
    // 先取最近的 compact 边界之后的全部消息作为本轮的上下文输入。
    // 语法点：[...arr] 是数组展开复制，≈ Java 的 new ArrayList<>(arr)，
    //         目的是不污染原数组（保持不可变，避免别处拿到意外修改）。
    /**
     * getMessagesAfterCompactBoundary 就是负责这个裁剪逻辑：它会从 messages 里找到压缩边界，然后返回边界之后的部分。
    后面的 [...] 是为了避免直接复用原数组引用。如果后面代码对 messagesForQuery 做 push、splice、filter 等操作，不会影响原始 messages。
    Java 里近似写法
    List<Message> messagesForQuery = new ArrayList<>(
        getMessagesAfterCompactBoundary(messages)
    );
    或者：
    List<Message> messagesForQuery = List.copyOf(
        getMessagesAfterCompactBoundary(messages)
    );
     */
    let messagesForQuery = [...getMessagesAfterCompactBoundary(messages)]

    let tracking = autoCompactTracking

    // Enforce per-message budget on aggregate tool result size. Runs BEFORE
    // microcompact — cached MC operates purely by tool_use_id (never inspects
    // content), so content replacement is invisible to it and the two compose
    // cleanly. No-ops when contentReplacementState is undefined (feature off).
    // Persist only for querySources that read records back on resume: agentId
    // routes to sidechain file (AgentTool resume) or session file (/resume).
    // Ephemeral runForkedAgent callers (agent_summary etc.) don't persist.
    /**
     * new Set(
      toolUseContext.options.tools
        .filter(t => !Number.isFinite(t.maxResultSizeChars))
        .map(t => t.name),
    )
    就是把这些“不限制大小”的工具名收集起来，后面传给 applyToolResultBudget，表示这些工具跳过预算裁剪。

    await applyToolResultBudget(...)
    applyToolResultBudget 是一个异步函数，用来对消息里的工具返回结果做“预算裁剪”。
    messagesForQuery = await applyToolResultBudget(...)
    它做的事情通常是：
    扫描消息里所有工具返回内容；
    如果某个工具结果太大，就把它替换成短预览；
    完整内容可能写入本地文件；
    返回替换后的消息列表。
    await 表示要等这个函数执行完，拿到处理后的 messagesForQuery，再继续往下走。
    整体意思是：
    在把消息发给模型之前，先对工具返回结果做大小预算控制；但那些 maxResultSizeChars 为 Infinity 的工具不参与这次裁剪，因为它们有自己的独立限制。
    简单类比：
    Number.isFinite：判断某个工具是否有“大小上限”；
    applyToolResultBudget：给没有独立上限的工具结果做统一瘦身；
    await：等瘦身完成，再拿结果继续往下走。
    “这段代码体现了 Agent 架构中‘防御性编程’和‘冷热数据分离’的思想。
面对工具输出不可控的问题，它没有选择让大模型去处理海量垃圾数据，而是在请求构建层（Request Builder）做了一层物理拦截。
通过两级预算算法（单工具 50KB + 聚合 200KB），将超大数据落盘，只在上下文中保留 2KB 的 Preview 和文件路径。这样既保留了数据的可追溯性（模型可以通过 Read 工具去读落盘的文件），又极大地压缩了 Token 消耗。
同时，通过 Number.isFinite 动态构建免死白名单，巧妙地规避了 Read 工具因落盘替换而引发的死循环问题，这是一个非常典型的边界条件处理（Edge Case Handling）。”
     */
    const persistReplacements =
      querySource.startsWith('agent:') ||
      querySource.startsWith('repl_main_thread')
    messagesForQuery = await applyToolResultBudget(
      messagesForQuery,
      toolUseContext.contentReplacementState,
      persistReplacements
        ? records =>
            void recordContentReplacement(
              records,
              toolUseContext.agentId,
            ).catch(logError)
        : undefined,
      new Set(
        toolUseContext.options.tools
          .filter(t => !Number.isFinite(t.maxResultSizeChars))
          .map(t => t.name),
      ),
    )

    // Apply snip before microcompact (both may run — they are not mutually exclusive).
    // snipTokensFreed is plumbed to autocompact so its threshold check reflects
    // what snip removed; tokenCountWithEstimation alone can't see it (reads usage
    // from the protected-tail assistant, which survives snip unchanged).
    let snipTokensFreed = 0
    if (feature('HISTORY_SNIP')) {
      queryCheckpoint('query_snip_start')
      /**
       * 这里的 ! 是 TypeScript 的 非空断言操作符。
      它告诉编译器：“我确定 snipModule 不会是 null 或 undefined，你别报错了。”
      和 ?. 的区别
      snipModule.snipCompactIfNeeded(...)	如果 snipModule 可能为 null，TS 会报错
      snipModule?.snipCompactIfNeeded(...)	如果为 null，直接返回 undefined，不会调用
      snipModule!.snipCompactIfNeeded(...)	强制告诉 TS “它不是 null”，如果运行时真为 null 会抛异常
       */
      const snipResult = snipModule!.snipCompactIfNeeded(messagesForQuery)
      messagesForQuery = snipResult.messages
      snipTokensFreed = snipResult.tokensFreed
      if (snipResult.boundaryMessage) {
        yield snipResult.boundaryMessage
      }
      queryCheckpoint('query_snip_end')
    }

    // Apply microcompact before autocompact
    queryCheckpoint('query_microcompact_start')
    const microcompactResult = await deps.microcompact(
      messagesForQuery,
      toolUseContext,
      querySource,
    )
    messagesForQuery = microcompactResult.messages
    // For cached microcompact (cache editing), defer boundary message until after
    // the API response so we can use actual cache_deleted_input_tokens.
    // Gated behind feature() so the string is eliminated from external builds.
    const pendingCacheEdits = feature('CACHED_MICROCOMPACT')
      ? microcompactResult.compactionInfo?.pendingCacheEdits
      : undefined
    queryCheckpoint('query_microcompact_end')

    // Project the collapsed context view and maybe commit more collapses.
    // Runs BEFORE autocompact so that if collapse gets us under the
    // autocompact threshold, autocompact is a no-op and we keep granular
    // context instead of a single summary.
    //
    // Nothing is yielded — the collapsed view is a read-time projection
    // over the REPL's full history. Summary messages live in the collapse
    // store, not the REPL array. This is what makes collapses persist
    // across turns: projectView() replays the commit log on every entry.
    // Within a turn, the view flows forward via state.messages at the
    // continue site (query.ts:1192), and the next projectView() no-ops
    // because the archived messages are already gone from its input.
    if (feature('CONTEXT_COLLAPSE') && contextCollapse) {
      const collapseResult = await contextCollapse.applyCollapsesIfNeeded(
        messagesForQuery,
        toolUseContext,
        querySource,
      )
      messagesForQuery = collapseResult.messages
    }
    /*
    这行代码的作用是将基础系统提示词（systemPrompt）与动态的上下文信息（systemContext）进行拼接合并，最终组装成一条完整的、可直接发送给大模型的 System Prompt 消息对象。
    部分	作用	类比理解
    systemPrompt	基础系统提示词，即 Claude Code 的核心人设、工具使用规范、输出格式约束等静态文本	相当于"宪法"，定义 Agent 是谁、能做什么、不能做什么
    systemContext	动态上下文信息，通常包含当前工作目录、Git 分支状态、操作系统信息、已加载的项目配置等运行时环境信息	相当于"现场简报"，告诉模型"你现在在什么环境下工作"
    appendSystemContext(...)	将动态上下文追加拼接到基础提示词末尾，返回一个合并后的字符串	把"宪法"和"现场简报"装订成一本完整的操作手册
    asSystemPrompt(...)	将拼接后的纯字符串包装成标准的 System Prompt 消息结构体（如 { role: 'system', content: '...' }），使其符合 Anthropic API 的消息格式要求	把操作手册套上标准信封，准备投递
    fullSystemPrompt	最终产物：一条完整的、结构化的系统提示消息，后续会被放入 messages 数组的最前面发送给模型	最终发出的那封"带完整说明书的信件"
    */
    const fullSystemPrompt = asSystemPrompt(
      appendSystemContext(systemPrompt, systemContext),
    )

    queryCheckpoint('query_autocompact_start')
    const { compactionResult, consecutiveFailures } = await deps.autocompact(
      messagesForQuery,
      toolUseContext,
      {
        systemPrompt,
        userContext,
        systemContext,
        toolUseContext,
        forkContextMessages: messagesForQuery,
      },
      querySource,
      tracking,
      snipTokensFreed,
    )
    queryCheckpoint('query_autocompact_end')

    if (compactionResult) {
      const {
        preCompactTokenCount,
        postCompactTokenCount,
        truePostCompactTokenCount,
        compactionUsage,
      } = compactionResult

      logEvent('tengu_auto_compact_succeeded', {
        originalMessageCount: messages.length,
        compactedMessageCount:
          compactionResult.summaryMessages.length +
          compactionResult.attachments.length +
          compactionResult.hookResults.length,
        preCompactTokenCount,
        postCompactTokenCount,
        truePostCompactTokenCount,
        compactionInputTokens: compactionUsage?.input_tokens,
        compactionOutputTokens: compactionUsage?.output_tokens,
        compactionCacheReadTokens:
          compactionUsage?.cache_read_input_tokens ?? 0,
        compactionCacheCreationTokens:
          compactionUsage?.cache_creation_input_tokens ?? 0,
        compactionTotalTokens: compactionUsage
          ? compactionUsage.input_tokens +
            (compactionUsage.cache_creation_input_tokens ?? 0) +
            (compactionUsage.cache_read_input_tokens ?? 0) +
            compactionUsage.output_tokens
          : 0,

        queryChainId: queryChainIdForAnalytics,
        queryDepth: queryTracking.depth,
      })

      // task_budget: capture pre-compact final context window before
      // messagesForQuery is replaced with postCompactMessages below.
      // iterations[-1] is the authoritative final window (post server tool
      // loops); see #304930.
      if (params.taskBudget) {
        const preCompactContext =
          finalContextTokensFromLastResponse(messagesForQuery)
        taskBudgetRemaining = Math.max(
          0,
          (taskBudgetRemaining ?? params.taskBudget.total) - preCompactContext,
        )
      }

      // Reset on every compact so turnCounter/turnId reflect the MOST RECENT
      // compact. recompactionInfo (autoCompact.ts:190) already captured the
      // old values for turnsSincePreviousCompact/previousCompactTurnId before
      // the call, so this reset doesn't lose those.
      tracking = {
        compacted: true,
        turnId: deps.uuid(),
        turnCounter: 0,
        consecutiveFailures: 0,
      }

      const postCompactMessages = buildPostCompactMessages(compactionResult)

      for (const message of postCompactMessages) {
        yield message
      }

      // Continue on with the current query call using the post compact messages
      messagesForQuery = postCompactMessages
    } else if (consecutiveFailures !== undefined) {
      /**
       * !== 严格不等于
      consecutiveFailures !== undefined
      意思是：consecutiveFailures 的值不是 undefined。
      !== 是严格不等于，既比较值也比较类型。和 != 的区别：
      表格
      表达式	结果	说明
      null != undefined	true? 不，是 false	!= 会做类型转换
      null !== undefined	true	!== 不做类型转换
      0 != '0'	false	!= 会转换类型
      0 !== '0'	true	!== 严格比较
      这里用 !== undefined 而不是 != null，通常是为了精确判断是否传了这个值，而不是判断真假。因为 0、''、false 都是 falsy，但它们是有效值。
       */
      // Autocompact failed — propagate failure count so the circuit breaker
      // can stop retrying on the next iteration.
      /**
       * ?? 空值合并运算符
      tracking ?? { compacted: false, turnId: '', turnCounter: 0 }
      意思是：如果 tracking 是 null 或 undefined，就用后面的默认对象；否则用 tracking 本身。
       */
      tracking = {
        ...(tracking ?? { compacted: false, turnId: '', turnCounter: 0 }),
        consecutiveFailures,
      }
    }

    //TODO: no need to set toolUseContext.messages during set-up since it is updated here
    toolUseContext = {
      ...toolUseContext,
      messages: messagesForQuery,
    }

    const assistantMessages: AssistantMessage[] = []
    const toolResults: (UserMessage | AttachmentMessage)[] = []
    // 下面这两个变量是**整个循环的开关**，理解它们就理解了循环何时继续：
    //   toolUseBlocks  —— 本轮模型要求使用的所有工具
    //   needsFollowUp  —— 只要上面的数组非空就为 true，是唯一的"继续下一轮"信号
    //                     一旦为 false，模型就是直接给答案了，走到阶段 5 收尾。
    //
    // 为什么不直接用 API 返回的 stop_reason === 'tool_use' 来判断？
    // 见下面一行 —— 那个字段在流式场景下并不总是可靠。
    // @see https://docs.claude.com/en/docs/build-with-claude/tool-use
    // Note: stop_reason === 'tool_use' is unreliable -- it's not always set correctly.
    // Set during streaming whenever a tool_use block arrives — the sole
    // loop-exit signal. If false after streaming, we're done (modulo stop-hook retry).
    const toolUseBlocks: ToolUseBlock[] = []
    let needsFollowUp = false

    queryCheckpoint('query_setup_start')
    const useStreamingToolExecution = config.gates.streamingToolExecution
    let streamingToolExecutor = useStreamingToolExecution
      ? new StreamingToolExecutor(
          toolUseContext.options.tools,
          canUseTool,
          toolUseContext,
        )
      : null

    const appState = toolUseContext.getAppState()
    const permissionMode = appState.toolPermissionContext.mode
    let currentModel = getRuntimeMainLoopModel({
      permissionMode,
      mainLoopModel: toolUseContext.options.mainLoopModel,
      exceeds200kTokens:
        permissionMode === 'plan' &&
        doesMostRecentAssistantMessageExceed200k(messagesForQuery),
    })

    queryCheckpoint('query_setup_end')

    // Create fetch wrapper once per query session to avoid memory retention.
    // Each call to createDumpPromptsFetch creates a closure that captures the request body.
    // Creating it once means only the latest request body is retained (~700KB),
    // instead of all request bodies from the session (~500MB for long sessions).
    // Note: agentId is effectively constant during a query() call - it only changes
    // between queries (e.g., /clear command or session resume).
    const dumpPromptsFetch = config.gates.isAnt
      ? createDumpPromptsFetch(toolUseContext.agentId ?? config.sessionId)
      : undefined

    // Block if we've hit the hard blocking limit (only applies when auto-compact is OFF)
    // This reserves space so users can still run /compact manually
    // Skip this check if compaction just happened - the compaction result is already
    // validated to be under the threshold, and tokenCountWithEstimation would use
    // stale input_tokens from kept messages that reflect pre-compaction context size.
    // Same staleness applies to snip: subtract snipTokensFreed (otherwise we'd
    // falsely block in the window where snip brought us under autocompact threshold
    // but the stale usage is still above blocking limit — before this PR that
    // window never existed because autocompact always fired on the stale count).
    // Also skip for compact/session_memory queries — these are forked agents that
    // inherit the full conversation and would deadlock if blocked here (the compact
    // agent needs to run to REDUCE the token count).
    // Also skip when reactive compact is enabled and automatic compaction is
    // allowed — the preempt's synthetic error returns before the API call,
    // so reactive compact would never see a prompt-too-long to react to.
    // Widened to walrus so RC can act as fallback when proactive fails.
    //
    // Same skip for context-collapse: its recoverFromOverflow drains
    // staged collapses on a REAL API 413, then falls through to
    // reactiveCompact. A synthetic preempt here would return before the
    // API call and starve both recovery paths. The isAutoCompactEnabled()
    // conjunct preserves the user's explicit "no automatic anything"
    // config — if they set DISABLE_AUTO_COMPACT, they get the preempt.
    // ▼▼▼ 阶段 2：硬阻断检查（上下文撑爆且自动压缩被关掉时，直接报错退出）▼▼▼
    let collapseOwnsIt = false
    if (feature('CONTEXT_COLLAPSE')) {
      collapseOwnsIt =
        (contextCollapse?.isContextCollapseEnabled() ?? false) &&
        isAutoCompactEnabled()
    }
    // Hoist media-recovery gate once per turn. Withholding (inside the
    // stream loop) and recovery (after) must agree; CACHED_MAY_BE_STALE can
    // flip during the 5-30s stream, and withhold-without-recover would eat
    // the message. PTL doesn't hoist because its withholding is ungated —
    // it predates the experiment and is already the control-arm baseline.
    const mediaRecoveryEnabled =
      reactiveCompact?.isReactiveCompactEnabled() ?? false
    if (
      !compactionResult &&
      querySource !== 'compact' &&
      querySource !== 'session_memory' &&
      !(
        reactiveCompact?.isReactiveCompactEnabled() && isAutoCompactEnabled()
      ) &&
      !collapseOwnsIt
    ) {
      const { isAtBlockingLimit } = calculateTokenWarningState(
        tokenCountWithEstimation(messagesForQuery) - snipTokensFreed,
        toolUseContext.options.mainLoopModel,
      )
      if (isAtBlockingLimit) {
        yield createAssistantAPIErrorMessage({
          content: PROMPT_TOO_LONG_ERROR_MESSAGE,
          error: 'invalid_request',
        })
        return { reason: 'blocking_limit' }
      }
    }

    // ▼▼▼ 阶段 3：调用模型 + 流式消费（★ 本文件最核心的一段）▼▼▼
    // 外层 while 是为了 fallback 重试准备的：主模型挂了就切成 fallbackModel 再跑一遍。
    let attemptWithFallback = true

    queryCheckpoint('query_api_loop_start')
    try {
      // ═══ 外层重试循环：正常情况下只跑一遍；只有触发模型降级(fallback)时，
//     才会把 attemptWithFallback 置回 true，用备用模型把整个请求重跑一遍 ═══
      while (attemptWithFallback) {
        // 先复位重试标记：本轮默认不再重试，除非 catch 里再次触发 fallback
        attemptWithFallback = false
        try {
          // 流式降级标记：模型输出到一半时若被服务端降级，onStreamingFallback 回调会把它置 true
          let streamingFallbackOccured = false
          // 性能打点：记录「开始调用模型 API 流式接口」的时间戳
          queryCheckpoint('query_api_streaming_start')
          // ★★ 整个文件最核心的一行 ★★
          // deps.callModel(...) 返回一个异步生成器，每收到模型的一小块输出就产出一个 message。
          // `for await` 会逐个 await 它 —— 这就实现了"流式"：
          //   UI 那边每拿到一个 message 就能立刻渲染，不用等模型全部说完。
          //
          // Java 视角：≈ Flux<Message>.subscribe(...)，但写成了同步风格的 for 循环，
          //            既好读又不会 callback hell。这是 async/await 最大的价值。
          //
          // 注意这个 for 循环体内做了 5 件事（下面按顺序排列）：
          //   ① fallback 发生时，先把上一批半成品作废（tombstone 墓碑消息）
          //   ② 回填 tool_use 的 input 字段（为了 transcript 序列化，但要克隆，
          //      改原对象会破坏 prompt caching 的字节比对）
          //   ③ 判断这条错误要不要"扣住不往外抛"（可恢复的错误先扣着）
          //   ④ 收集 tool_use 块，有就置 needsFollowUp = true
          //   ⑤ 把流式执行器已完成的工具结果也 yield 出去
          for await (const message of deps.callModel({
            // —— 以下是传给 callModel 的入参 ——
            // messages：把用户上下文(环境信息、系统提醒等)拼到历史消息最前面，作为本次请求的完整对话
            messages: prependUserContext(messagesForQuery, userContext),
            // systemPrompt：组装好的完整系统提示词（主提示词 + append 追加部分）
            systemPrompt: fullSystemPrompt,
            thinkingConfig: toolUseContext.options.thinkingConfig,
            tools: toolUseContext.options.tools,
            // signal：中断信号。用户按 Esc / 会话取消时，通过这个 AbortSignal 立刻掐断模型请求
            signal: toolUseContext.abortController.signal,
            options: {
              // options：模型调用的细粒度配置。
              // getToolPermissionContext：每次现取最新的工具权限上下文（允许/禁止哪些工具），
              // 用 getter 而不是快照，保证权限变更能实时生效
              async getToolPermissionContext() {
                const appState = toolUseContext.getAppState()
                return appState.toolPermissionContext
              },
              // model：当前使用的模型；fallback 重试时这里已被换成备用模型
              model: currentModel,
              // 条件展开：只有 fastMode 功能开关打开时，才把 fastMode 字段传进去
              ...(config.gates.fastModeEnabled && {
                fastMode: appState.fastMode,
              }),
              toolChoice: undefined,
              isNonInteractiveSession:
                toolUseContext.options.isNonInteractiveSession,
              // fallbackModel：告诉底层「主力模型不可用时可以降级到谁」
              fallbackModel,
              // 流式降级回调：底层在流中途切换模型时调用，这里只负责把标记置 true，
              // 真正的清理动作在循环体开头的 if (streamingFallbackOccured) 里做
              onStreamingFallback: () => {
                streamingFallbackOccured = true
              },
              querySource,
              // agents / allowedAgentTypes：当前可用的子智能体定义及允许的类型白名单（供 AgentTool 派发用）
              agents: toolUseContext.options.agentDefinitions.activeAgents,
              allowedAgentTypes:
                toolUseContext.options.agentDefinitions.allowedAgentTypes,
              hasAppendSystemPrompt:
                !!toolUseContext.options.appendSystemPrompt,
              maxOutputTokensOverride,
              fetchOverride: dumpPromptsFetch,
              // mcpTools：所有已连接 MCP 服务器提供的工具清单
              // hasPendingMcpServers：是否还有 MCP 服务器在连接中（有的话工具集不完整，需告知模型）
              mcpTools: appState.mcp.tools,
              hasPendingMcpServers: appState.mcp.clients.some(
                c => c.type === 'pending',
              ),
              queryTracking,
              // effortValue：推理力度档位；advisorModel：顾问模型；skipCacheWrite：本次是否跳过 prompt cache 写入
              effortValue: appState.effortValue,
              advisorModel: appState.advisorModel,
              skipCacheWrite,
              agentId: toolUseContext.agentId,
              addNotification: toolUseContext.addNotification,
              // taskBudget：任务级 token 预算（总量 + 剩余额度），有才传，用于限制整个任务的开销
              ...(params.taskBudget && {
                taskBudget: {
                  total: params.taskBudget.total,
                  ...(taskBudgetRemaining !== undefined && {
                    remaining: taskBudgetRemaining,
                  }),
                },
              }),
            },
          })) {
            // ── 循环体第①步：流式降级善后 ──
            // 降级前主力模型已吐出的半截消息全部作废：不复用第一批 tool_calls，
            // 否则要合并不同 id 的 assistant 消息、还会产生重复的 tool_results
            // We won't use the tool_calls from the first attempt
            // We could.. but then we'd have to merge assistant messages
            // with different ids and double up on full the tool_results
            if (streamingFallbackOccured) {
              // Yield tombstones for orphaned messages so they're removed from UI and transcript.
              // These partial messages (especially thinking blocks) have invalid signatures
              // that would cause "thinking blocks cannot be modified" API errors.
              // 给每条孤儿消息 yield 一个 tombstone(墓碑)，通知 UI 和 transcript 把它们删掉。
              // 半截 thinking 块的签名是无效的，留着会触发 API 400（thinking blocks cannot be modified）
              for (const msg of assistantMessages) {
                yield { type: 'tombstone' as const, message: msg }
              }
              logEvent('tengu_orphaned_messages_tombstoned', {
                orphanedMessageCount: assistantMessages.length,
                queryChainId: queryChainIdForAnalytics,
                queryDepth: queryTracking.depth,
              })

              // 清空本轮攒下的所有累积状态：assistant 消息、工具结果、tool_use 块、追问标记
              assistantMessages.length = 0
              toolResults.length = 0
              toolUseBlocks.length = 0
              needsFollowUp = false

              // Discard pending results from the failed streaming attempt and create
              // a fresh executor. This prevents orphan tool_results (with old tool_use_ids)
              // from being yielded after the fallback response arrives.
              if (streamingToolExecutor) {
                streamingToolExecutor.discard()
                streamingToolExecutor = new StreamingToolExecutor(
                  toolUseContext.options.tools,
                  canUseTool,
                  toolUseContext,
                )
              }
            }
            // ── 循环体第②步：克隆消息并回填 tool_use.input ──
            // 对外 yield 的副本补齐派生字段（供 SDK 流输出 / transcript 序列化用）；
            // 原始 message 一个字节都不改——它稍后要原样回传给 API，改了会破坏 prompt cache 的字节比对
            // Backfill tool_use inputs on a cloned message before yield so
            // SDK stream output and transcript serialization see legacy/derived
            // fields. The original `message` is left untouched for
            // assistantMessages.push below — it flows back to the API and
            // mutating it would break prompt caching (byte mismatch).
            let yieldMessage: typeof message = message
            if (message.type === 'assistant') {
              let clonedContent: typeof message.message.content | undefined
              for (let i = 0; i < message.message.content.length; i++) {
                const block = message.message.content[i]!
                if (
                  block.type === 'tool_use' &&
                  typeof block.input === 'object' &&
                  block.input !== null
                ) {
                  // 只处理 input 为对象的 tool_use 块：按名字找到工具定义，看它是否提供 backfillObservableInput 钩子
                  const tool = findToolByName(
                    toolUseContext.options.tools,
                    block.name,
                  )
                  if (tool?.backfillObservableInput) {
                    const originalInput = block.input as Record<string, unknown>
                    const inputCopy = { ...originalInput }
                    tool.backfillObservableInput(inputCopy)
                    // Only yield a clone when backfill ADDED fields; skip if
                    // it only OVERWROTE existing ones (e.g. file tools
                    // expanding file_path). Overwrites change the serialized
                    // transcript and break VCR fixture hashes on resume,
                    // while adding nothing the SDK stream needs — hooks get
                    // the expanded path via toolExecution.ts separately.
                    const addedFields = Object.keys(inputCopy).some(
                      k => !(k in originalInput),
                    )
                    // 只有「新增了字段」才值得克隆；纯覆盖已有字段(如展开 file_path)不克隆，
                    // 否则序列化结果变化会破坏恢复会话时 VCR 录制的哈希比对
                    if (addedFields) {
                      clonedContent ??= [...message.message.content]
                      clonedContent[i] = { ...block, input: inputCopy }
                    }
                  }
                }
              }
              // 有任何块被回填过，就组装一个浅克隆的消息壳子用于对外 yield
              if (clonedContent) {
                yieldMessage = {
                  ...message,
                  message: { ...message.message, content: clonedContent },
                }
              }
            }
            // ── 循环体第③步：可恢复错误先「扣住」不外抛 ──
            // prompt 超长 / 输出截断 / 媒体过大这类错误，先不 yield 给上层，
            // 等后面的恢复机制(上下文折叠、反应式压缩、截断重试)确认能不能救回来；
            // 但消息仍会 push 进 assistantMessages，供恢复检查逻辑找到它
            // Withhold recoverable errors (prompt-too-long, max-output-tokens)
            // until we know whether recovery (collapse drain / reactive
            // compact / truncation retry) can succeed. Still pushed to
            // assistantMessages so the recovery checks below find them.
            // Either subsystem's withhold is sufficient — they're
            // independent so turning one off doesn't break the other's
            // recovery path.
            //
            // feature() only works in if/ternary conditions (bun:bundle
            // tree-shaking constraint), so the collapse check is nested
            // rather than composed.
            let withheld = false
            // 两套压缩子系统各自独立判断是否扣留，任一命中即扣住；
            // feature() 只能写在 if/三元条件里(bun 打包树摇约束)，所以折叠检查写成嵌套而非合并条件
            if (feature('CONTEXT_COLLAPSE')) {
              if (
                contextCollapse?.isWithheldPromptTooLong(
                  message,
                  isPromptTooLongMessage,
                  querySource,
                )
              ) {
                withheld = true
              }
            }
            if (reactiveCompact?.isWithheldPromptTooLong(message)) {
              withheld = true
            }
            if (
              mediaRecoveryEnabled &&
              reactiveCompact?.isWithheldMediaSizeError(message)
            ) {
              withheld = true
            }
            if (isWithheldMaxOutputTokens(message)) {
              withheld = true
            }
            // 没被扣留的消息才真正 yield 出去（UI 由此实现逐块流式渲染）
            if (!withheld) {
              yield yieldMessage
            }
            if (message.type === 'assistant') {
              // ── 循环体第④步：收集 assistant 消息与 tool_use 块 ──
              // 注意 push 的是原始 message（未回填的），保证回传 API 的字节不变
              assistantMessages.push(message)

              // 过滤出本条消息里的 tool_use 块；只要出现工具调用，就标记 needsFollowUp=true，
              // 外层主循环据此知道「执行完工具后还要再问一轮模型」
              const msgToolUseBlocks = message.message.content.filter(
                content => content.type === 'tool_use',
              ) as ToolUseBlock[]
              if (msgToolUseBlocks.length > 0) {
                toolUseBlocks.push(...msgToolUseBlocks)
                needsFollowUp = true
              }

              if (
                streamingToolExecutor &&
                !toolUseContext.abortController.signal.aborted
              ) {
                // 流式工具执行：模型还在往下说，就把已收到的工具调用提前喂给执行器开跑（并行抢时间）
                for (const toolBlock of msgToolUseBlocks) {
                  streamingToolExecutor.addTool(toolBlock, message)
                }
              }
            }

            if (
              streamingToolExecutor &&
              !toolUseContext.abortController.signal.aborted
            ) {
              // ── 循环体第⑤步：收割已完成的工具结果 ──
              // 执行器里谁先跑完就把谁的结果 yield 出去，同时规范化成 API 格式存入 toolResults，
              // 供下一轮请求作为 user 消息(tool_result)回传
              for (const result of streamingToolExecutor.getCompletedResults()) {
                if (result.message) {
                  yield result.message
                  toolResults.push(
                    ...normalizeMessagesForAPI(
                      [result.message],
                      toolUseContext.options.tools,
                    ).filter(_ => _.type === 'user'),
                  )
                }
              }
            }
          }
          // 性能打点：模型流式输出结束
          queryCheckpoint('query_api_streaming_end')

          // ── 收尾：微压缩边界消息 ──
          // 用 API 实际回报的「缓存删除 token 数」(而非客户端估算)来生成微压缩边界消息；
          // 整块被 feature() 包住，外部构建会把相关字符串整体树摇掉
          // Yield deferred microcompact boundary message using actual API-reported
          // token deletion count instead of client-side estimates.
          // Entire block gated behind feature() so the excluded string
          // is eliminated from external builds.
          if (feature('CACHED_MICROCOMPACT') && pendingCacheEdits) {
            const lastAssistant = assistantMessages.at(-1)
            // The API field is cumulative/sticky across requests, so we
            // subtract the baseline captured before this request to get the delta.
            const usage = lastAssistant?.message.usage
            // API 的该字段是跨请求累计值，减去本次请求前记下的基线，才得到本次真实删除量
            const cumulativeDeleted = usage
              ? ((usage as unknown as Record<string, number>)
                  .cache_deleted_input_tokens ?? 0)
              : 0
            const deletedTokens = Math.max(
              0,
              cumulativeDeleted - pendingCacheEdits.baselineCacheDeletedTokens,
            )
            // 确实删了 token 才 yield 边界消息，告知上层「这里发生过一次上下文微压缩」
            if (deletedTokens > 0) {
              yield createMicrocompactBoundaryMessage(
                pendingCacheEdits.trigger,
                0,
                deletedTokens,
                pendingCacheEdits.deletedToolIds,
                [],
              )
            }
          }
        // ═══ 异常处理：只拦截「降级触发」这一种错误，其余原样上抛 ═══
        } catch (innerError) {
          if (innerError instanceof FallbackTriggeredError && fallbackModel) {
            // Fallback was triggered - switch model and retry
            // 确认是 FallbackTriggeredError 且配置了备用模型：切换模型，标记重试
            currentModel = fallbackModel
            attemptWithFallback = true

            // Clear assistant messages since we'll retry the entire request
            // 整个请求要重跑，先给已有 tool_use 补上占位的 tool_result（API 要求成对出现），
            // 然后清空全部累积状态，防止旧数据泄漏进重试轮
            yield* yieldMissingToolResultBlocks(
              assistantMessages,
              'Model fallback triggered',
            )
            assistantMessages.length = 0
            toolResults.length = 0
            toolUseBlocks.length = 0
            needsFollowUp = false

            // Discard pending results from the failed attempt and create a
            // fresh executor. This prevents orphan tool_results (with old
            // tool_use_ids) from leaking into the retry.
            if (streamingToolExecutor) {
              streamingToolExecutor.discard()
              streamingToolExecutor = new StreamingToolExecutor(
                toolUseContext.options.tools,
                canUseTool,
                toolUseContext,
              )
            }

            // Update tool use context with new model
            // 同步更新工具上下文里的主循环模型，后续轮次也用备用模型
            toolUseContext.options.mainLoopModel = fallbackModel

            // thinking 签名与模型绑定：把受保护模型的 thinking 块回放给不支持的备用模型会 400，
            // 所以内部用户(ant)重试前先剥掉签名块，给备用模型一份干净历史
            // Thinking signatures are model-bound: replaying a protected-thinking
            // block (e.g. capybara) to an unprotected fallback (e.g. opus) 400s.
            // Strip before retry so the fallback model gets clean history.
            if (process.env.USER_TYPE === 'ant') {
              messagesForQuery = stripSignatureBlocks(messagesForQuery)
            }

            // Log the fallback event
            // 埋点：记录降级事件（原模型、备用模型、入口、链路 id、深度）
            logEvent('tengu_model_fallback_triggered', {
              original_model:
                innerError.originalModel as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              fallback_model:
                fallbackModel as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              entrypoint:
                'cli' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              queryChainId: queryChainIdForAnalytics,
              queryDepth: queryTracking.depth,
            })

            // 给用户一条 warning 级系统提示：「因原模型需求过高，已切换到备用模型」
            // Yield system message about fallback — use 'warning' level so
            // users see the notification without needing verbose mode
            yield createSystemMessage(
              `Switched to ${renderModelName(innerError.fallbackModel)} due to high demand for ${renderModelName(innerError.originalModel)}`,
              'warning',
            )

            // 回到 while 顶部，用备用模型把整个请求完整重跑一遍（不是接着断点续传）
            continue
          }
          // 不是降级错误（或没配备用模型）：原样抛给更外层处理
          throw innerError
        }
      }
    } catch (error) {
      logError(error)
      const errorMessage =
        error instanceof Error ? error.message : String(error)
      logEvent('tengu_query_error', {
        assistantMessages: assistantMessages.length,
        toolUses: assistantMessages.flatMap(_ =>
          _.message.content.filter(content => content.type === 'tool_use'),
        ).length,

        queryChainId: queryChainIdForAnalytics,
        queryDepth: queryTracking.depth,
      })

      // Handle image size/resize errors with user-friendly messages
      if (
        error instanceof ImageSizeError ||
        error instanceof ImageResizeError
      ) {
        yield createAssistantAPIErrorMessage({
          content: error.message,
        })
        return { reason: 'image_error' }
      }

      // Generally queryModelWithStreaming should not throw errors but instead
      // yield them as synthetic assistant messages. However if it does throw
      // due to a bug, we may end up in a state where we have already emitted
      // a tool_use block but will stop before emitting the tool_result.
      yield* yieldMissingToolResultBlocks(assistantMessages, errorMessage)

      // Surface the real error instead of a misleading "[Request interrupted
      // by user]" — this path is a model/runtime failure, not a user action.
      // SDK consumers were seeing phantom interrupts on e.g. Node 18's missing
      // Array.prototype.with(), masking the actual cause.
      yield createAssistantAPIErrorMessage({
        content: errorMessage,
      })

      // To help track down bugs, log loudly for ants
      logAntError('Query error', error)
      return { reason: 'model_error', error }
    }

    // Execute post-sampling hooks after model response is complete
    if (assistantMessages.length > 0) {
      void executePostSamplingHooks(
        [...messagesForQuery, ...assistantMessages],
        systemPrompt,
        userContext,
        systemContext,
        toolUseContext,
        querySource,
      )
    }

    // ▼▼▼ 阶段 4：流式中断处理（用户在模型吐字过程中按了 Ctrl+C）▼▼▼
    // We need to handle a streaming abort before anything else.
    // When using streamingToolExecutor, we must consume getRemainingResults() so the
    // executor can generate synthetic tool_result blocks for queued/in-progress tools.
    // Without this, tool_use blocks would lack matching tool_result blocks.
    if (toolUseContext.abortController.signal.aborted) {
      if (streamingToolExecutor) {
        // Consume remaining results - executor generates synthetic tool_results for
        // aborted tools since it checks the abort signal in executeTool()
        for await (const update of streamingToolExecutor.getRemainingResults()) {
          if (update.message) {
            yield update.message
          }
        }
      } else {
        yield* yieldMissingToolResultBlocks(
          assistantMessages,
          'Interrupted by user',
        )
      }
      // chicago MCP: auto-unhide + lock release on interrupt. Same cleanup
      // as the natural turn-end path in stopHooks.ts. Main thread only —
      // see stopHooks.ts for the subagent-releasing-main's-lock rationale.
      if (feature('CHICAGO_MCP') && !toolUseContext.agentId) {
        try {
          const { cleanupComputerUseAfterTurn } = await import(
            './utils/computerUse/cleanup.js'
          )
          await cleanupComputerUseAfterTurn(toolUseContext)
        } catch {
          // Failures are silent — this is dogfooding cleanup, not critical path
        }
      }

      // Skip the interruption message for submit-interrupts — the queued
      // user message that follows provides sufficient context.
      if (toolUseContext.abortController.signal.reason !== 'interrupt') {
        yield createUserInterruptionMessage({
          toolUse: false,
        })
      }
      return { reason: 'aborted_streaming' }
    }

    // Yield tool use summary from previous turn — haiku (~1s) resolved during model streaming (5-30s)
    if (pendingToolUseSummary) {
      const summary = await pendingToolUseSummary
      if (summary) {
        yield summary
      }
    }

    // ▼▼▼ 阶段 5：收尾（模型没有再要工具 → 本轮该结束了）▼▼▼
    // 但"该结束"不等于"直接结束"：还要先尝试从各种可恢复的错误中捞回来。
    if (!needsFollowUp) {
      // 语法点：`.at(-1)` 取数组最后一个元素（支持负索引）。
      // Java 里要写 list.get(list.size()-1)，且空列表会抛异常；
      // 这里空数组返回 undefined，所以后面到处是 `?.` 可选链。
      const lastMessage = assistantMessages.at(-1)

      // Prompt-too-long recovery: the streaming loop withheld the error
      // (see withheldByCollapse / withheldByReactive above). Try collapse
      // drain first (cheap, keeps granular context), then reactive compact
      // (full summary). Single-shot on each — if a retry still 413's,
      // the next stage handles it or the error surfaces.
      const isWithheld413 =
        lastMessage?.type === 'assistant' &&
        lastMessage.isApiErrorMessage &&
        isPromptTooLongMessage(lastMessage)
      // Media-size rejections (image/PDF/many-image) are recoverable via
      // reactive compact's strip-retry. Unlike PTL, media errors skip the
      // collapse drain — collapse doesn't strip images. mediaRecoveryEnabled
      // is the hoisted gate from before the stream loop (same value as the
      // withholding check — these two must agree or a withheld message is
      // lost). If the oversized media is in the preserved tail, the
      // post-compact turn will media-error again; hasAttemptedReactiveCompact
      // prevents a spiral and the error surfaces.
      const isWithheldMedia =
        mediaRecoveryEnabled &&
        reactiveCompact?.isWithheldMediaSizeError(lastMessage)
      if (isWithheld413) {
        // First: drain all staged context-collapses. Gated on the PREVIOUS
        // transition not being collapse_drain_retry — if we already drained
        // and the retry still 413'd, fall through to reactive compact.
        if (
          feature('CONTEXT_COLLAPSE') &&
          contextCollapse &&
          state.transition?.reason !== 'collapse_drain_retry'
        ) {
          const drained = contextCollapse.recoverFromOverflow(
            messagesForQuery,
            querySource,
          )
          if (drained.committed > 0) {
            const next: State = {
              messages: drained.messages,
              toolUseContext,
              autoCompactTracking: tracking,
              maxOutputTokensRecoveryCount,
              hasAttemptedReactiveCompact,
              maxOutputTokensOverride: undefined,
              pendingToolUseSummary: undefined,
              stopHookActive: undefined,
              turnCount,
              transition: {
                reason: 'collapse_drain_retry',
                committed: drained.committed,
              },
            }
            state = next
            continue
          }
        }
      }
      if ((isWithheld413 || isWithheldMedia) && reactiveCompact) {
        const compacted = await reactiveCompact.tryReactiveCompact({
          hasAttempted: hasAttemptedReactiveCompact,
          querySource,
          aborted: toolUseContext.abortController.signal.aborted,
          messages: messagesForQuery,
          cacheSafeParams: {
            systemPrompt,
            userContext,
            systemContext,
            toolUseContext,
            forkContextMessages: messagesForQuery,
          },
        })

        if (compacted) {
          // task_budget: same carryover as the proactive path above.
          // messagesForQuery still holds the pre-compact array here (the
          // 413-failed attempt's input).
          if (params.taskBudget) {
            const preCompactContext =
              finalContextTokensFromLastResponse(messagesForQuery)
            taskBudgetRemaining = Math.max(
              0,
              (taskBudgetRemaining ?? params.taskBudget.total) -
                preCompactContext,
            )
          }

          const postCompactMessages = buildPostCompactMessages(compacted)
          for (const msg of postCompactMessages) {
            yield msg
          }
          const next: State = {
            messages: postCompactMessages,
            toolUseContext,
            autoCompactTracking: undefined,
            maxOutputTokensRecoveryCount,
            hasAttemptedReactiveCompact: true,
            maxOutputTokensOverride: undefined,
            pendingToolUseSummary: undefined,
            stopHookActive: undefined,
            turnCount,
            transition: { reason: 'reactive_compact_retry' },
          }
          state = next
          continue
        }

        // No recovery — surface the withheld error and exit. Do NOT fall
        // through to stop hooks: the model never produced a valid response,
        // so hooks have nothing meaningful to evaluate. Running stop hooks
        // on prompt-too-long creates a death spiral: error → hook blocking
        // → retry → error → … (the hook injects more tokens each cycle).
        yield lastMessage
        void executeStopFailureHooks(lastMessage, toolUseContext)
        return { reason: isWithheldMedia ? 'image_error' : 'prompt_too_long' }
      } else if (feature('CONTEXT_COLLAPSE') && isWithheld413) {
        // reactiveCompact compiled out but contextCollapse withheld and
        // couldn't recover (staged queue empty/stale). Surface. Same
        // early-return rationale — don't fall through to stop hooks.
        yield lastMessage
        void executeStopFailureHooks(lastMessage, toolUseContext)
        return { reason: 'prompt_too_long' }
      }

      // Check for max_output_tokens and inject recovery message. The error
      // was withheld from the stream above; only surface it if recovery
      // exhausts.
      if (isWithheldMaxOutputTokens(lastMessage)) {
        // Escalating retry: if we used the capped 8k default and hit the
        // limit, retry the SAME request at 64k — no meta message, no
        // multi-turn dance. This fires once per turn (guarded by the
        // override check), then falls through to multi-turn recovery if
        // 64k also hits the cap.
        // 3P default: false (not validated on Bedrock/Vertex)
        const capEnabled = getFeatureValue_CACHED_MAY_BE_STALE(
          'tengu_otk_slot_v1',
          false,
        )
        if (
          capEnabled &&
          maxOutputTokensOverride === undefined &&
          !process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS
        ) {
          logEvent('tengu_max_tokens_escalate', {
            escalatedTo: ESCALATED_MAX_TOKENS,
          })
          const next: State = {
            messages: messagesForQuery,
            toolUseContext,
            autoCompactTracking: tracking,
            maxOutputTokensRecoveryCount,
            hasAttemptedReactiveCompact,
            maxOutputTokensOverride: ESCALATED_MAX_TOKENS,
            pendingToolUseSummary: undefined,
            stopHookActive: undefined,
            turnCount,
            transition: { reason: 'max_output_tokens_escalate' },
          }
          state = next
          continue
        }

        if (maxOutputTokensRecoveryCount < MAX_OUTPUT_TOKENS_RECOVERY_LIMIT) {
          const recoveryMessage = createUserMessage({
            content:
              `Output token limit hit. Resume directly — no apology, no recap of what you were doing. ` +
              `Pick up mid-thought if that is where the cut happened. Break remaining work into smaller pieces.`,
            isMeta: true,
          })

          const next: State = {
            messages: [
              ...messagesForQuery,
              ...assistantMessages,
              recoveryMessage,
            ],
            toolUseContext,
            autoCompactTracking: tracking,
            maxOutputTokensRecoveryCount: maxOutputTokensRecoveryCount + 1,
            hasAttemptedReactiveCompact,
            maxOutputTokensOverride: undefined,
            pendingToolUseSummary: undefined,
            stopHookActive: undefined,
            turnCount,
            transition: {
              reason: 'max_output_tokens_recovery',
              attempt: maxOutputTokensRecoveryCount + 1,
            },
          }
          state = next
          continue
        }

        // Recovery exhausted — surface the withheld error now.
        yield lastMessage
      }

      // Skip stop hooks when the last message is an API error (rate limit,
      // prompt-too-long, auth failure, etc.). The model never produced a
      // real response — hooks evaluating it create a death spiral:
      // error → hook blocking → retry → error → …
      if (lastMessage?.isApiErrorMessage) {
        /**
         * 这里的 void 是 JavaScript/TypeScript 的 void 运算符，它的作用是：执行一个表达式，然后丢弃其返回值，始终返回 undefined。
         */
        void executeStopFailureHooks(lastMessage, toolUseContext)
        return { reason: 'completed' }
      }

      const stopHookResult = yield* handleStopHooks(
        messagesForQuery,
        assistantMessages,
        systemPrompt,
        userContext,
        systemContext,
        toolUseContext,
        querySource,
        stopHookActive,
      )

      if (stopHookResult.preventContinuation) {
        return { reason: 'stop_hook_prevented' }
      }

      if (stopHookResult.blockingErrors.length > 0) {
        const next: State = {
          messages: [
            ...messagesForQuery,
            ...assistantMessages,
            ...stopHookResult.blockingErrors,
          ],
          toolUseContext,
          autoCompactTracking: tracking,
          maxOutputTokensRecoveryCount: 0,
          // Preserve the reactive compact guard — if compact already ran and
          // couldn't recover from prompt-too-long, retrying after a stop-hook
          // blocking error will produce the same result. Resetting to false
          // here caused an infinite loop: compact → still too long → error →
          // stop hook blocking → compact → … burning thousands of API calls.
          hasAttemptedReactiveCompact,
          maxOutputTokensOverride: undefined,
          pendingToolUseSummary: undefined,
          stopHookActive: true,
          turnCount,
          transition: { reason: 'stop_hook_blocking' },
        }
        state = next
        continue
      }

      if (feature('TOKEN_BUDGET')) {
        const decision = checkTokenBudget(
          budgetTracker!,
          toolUseContext.agentId,
          getCurrentTurnTokenBudget(),
          getTurnOutputTokens(),
        )

        if (decision.action === 'continue') {
          incrementBudgetContinuationCount()
          logForDebugging(
            `Token budget continuation #${decision.continuationCount}: ${decision.pct}% (${decision.turnTokens.toLocaleString()} / ${decision.budget.toLocaleString()})`,
          )
          state = {
            messages: [
              ...messagesForQuery,
              ...assistantMessages,
              createUserMessage({
                content: decision.nudgeMessage,
                isMeta: true,
              }),
            ],
            toolUseContext,
            autoCompactTracking: tracking,
            maxOutputTokensRecoveryCount: 0,
            hasAttemptedReactiveCompact: false,
            maxOutputTokensOverride: undefined,
            pendingToolUseSummary: undefined,
            stopHookActive: undefined,
            turnCount,
            transition: { reason: 'token_budget_continuation' },
          }
          continue
        }

        if (decision.completionEvent) {
          if (decision.completionEvent.diminishingReturns) {
            logForDebugging(
              `Token budget early stop: diminishing returns at ${decision.completionEvent.pct}%`,
            )
          }
          logEvent('tengu_token_budget_completed', {
            ...decision.completionEvent,
            queryChainId: queryChainIdForAnalytics,
            queryDepth: queryTracking.depth,
          })
        }
      }

      return { reason: 'completed' }
    }

    let shouldPreventContinuation = false
    let updatedToolUseContext = toolUseContext

    queryCheckpoint('query_tool_execution_start')


    if (streamingToolExecutor) {
      logEvent('tengu_streaming_tool_execution_used', {
        tool_count: toolUseBlocks.length,
        queryChainId: queryChainIdForAnalytics,
        queryDepth: queryTracking.depth,
      })
    } else {
      logEvent('tengu_streaming_tool_execution_not_used', {
        tool_count: toolUseBlocks.length,
        queryChainId: queryChainIdForAnalytics,
        queryDepth: queryTracking.depth,
      })
    }

    // ▼▼▼ 阶段 6：执行工具（模型要求用工具 → 真正去干活）▼▼▼
    // 两条路径：
    //   · streamingToolExecutor —— 「边流式收边执行」，模型还没吐完就开始跑工具，省时间
    //   · runTools              —— 传统路径，等模型说完再统一执行
    // 两者产出的都是异步生成器，所以下面统一用 for await 消费，调用方无需区分。
    const toolUpdates = streamingToolExecutor
      ? streamingToolExecutor.getRemainingResults()
      : runTools(toolUseBlocks, assistantMessages, canUseTool, toolUseContext)

    // 逐个等待工具执行结果。每拿到一个就立刻 yield 出去给 UI 渲染，
    // 用户因此能看到工具一个接一个完成，而不是全部跑完才一起显示。
    // 遍历工具执行产生的流式更新事件（toolUpdates 是一个异步迭代器）
    for await (const update of toolUpdates) {
      // 如果这次更新包含消息内容（即模型产生了输出）
      if (update.message) {
        // 将消息产出给调用者（流式输出，让前端能实时看到内容）
        yield update.message

        // 检查是否是"hook 停止续写"类型的附件
        // 这种附件表示上游钩子（如 skill 钩子）决定阻止继续执行
        if (
          update.message.type === 'attachment' &&
          update.message.attachment.type === 'hook_stopped_continuation'
        ) {
          // 标记：后续应阻止继续执行循环
          shouldPreventContinuation = true
        }

        // 将工具结果规范化为 API 格式，并只保留 type === 'user' 的消息
        // 这些 user 消息中包含 tool_result 块，需要收集起来传给下一轮对话
        toolResults.push(
          ...normalizeMessagesForAPI(
            [update.message],
            toolUseContext.options.tools,
          ).filter(_ => _.type === 'user'),
        )
      }

      // 如果这次更新携带了新的上下文（如工具修改了配置、更新了 tracking 信息等）
      if (update.newContext) {
        // 不可变更新：在 update.newContext 的基础上追加 queryTracking 字段
        // ...update.newContext 展开原有属性，queryTracking 追加/覆盖
        updatedToolUseContext = {
          ...update.newContext,
          queryTracking,
        }
      }
    }

    // 打检查点：标记工具执行阶段结束，用于性能追踪和调试
    queryCheckpoint('query_tool_execution_end')

    // Generate tool use summary after tool batch completes — passed to next recursive call
    // 工具批次执行完毕后，生成工具使用摘要 —— 这个摘要会传递到下一轮递归调用中
    // 声明一个可能为 undefined 的 Promise，用于异步生成摘要
    let nextPendingToolUseSummary:
      | Promise<ToolUseSummaryMessage | null>
      | undefined

    // 决定是否要生成工具使用摘要，需要同时满足以下所有条件：
    if (
      // 1. 功能开关已开启（编译期/配置期控制）
      config.gates.emitToolUseSummaries &&
      // 2. 本轮确实有工具被调用（toolUseBlocks 不为空）
      toolUseBlocks.length > 0 &&
      // 3. 请求未被取消（abortController 未被 abort）
      !toolUseContext.abortController.signal.aborted &&
      // 4. 不是子 Agent 的请求（subagent 不在 mobile UI 中展示，跳过 Haiku 调用以节省资源）
      !toolUseContext.agentId
    ) {
      // === 步骤1：提取助手最后一条文本消息作为上下文 ===

      // 从 assistantMessages 中取最后一条助手消息（at(-1) 是数组最后一个元素）
      const lastAssistantMessage = assistantMessages.at(-1)
      let lastAssistantText: string | undefined

      if (lastAssistantMessage) {
        // 从消息内容中筛选出 type === 'text' 的文本块
        const textBlocks = lastAssistantMessage.message.content.filter(
          block => block.type === 'text',
        )
        // 如果有文本块，取最后一个文本块的内容
        if (textBlocks.length > 0) {
          const lastTextBlock = textBlocks.at(-1)
          // 类型守卫：确保这个文本块有 text 属性
          if (lastTextBlock && 'text' in lastTextBlock) {
            lastAssistantText = lastTextBlock.text
          }
        }
      }

      // === 步骤2：收集每个工具调用的详细信息，用于生成摘要 ===

      // 提取所有工具调用块的 ID 列表
      const toolUseIds = toolUseBlocks.map(block => block.id)

      // 为每个工具调用块匹配对应的执行结果，组装摘要所需的数据
      const toolInfoForSummary = toolUseBlocks.map(block => {
        // 在 toolResults 中查找与该工具调用 ID 匹配的结果
        const toolResult = toolResults.find(
          result =>
            result.type === 'user' &&
            Array.isArray(result.message.content) &&
            result.message.content.some(
              content =>
                content.type === 'tool_result' &&
                content.tool_use_id === block.id,
            ),
        )

        // 安全地提取工具结果中的 content 字段
        const resultContent =
          toolResult?.type === 'user' &&
          Array.isArray(toolResult.message.content)
            ? toolResult.message.content.find(
                // 类型谓词：缩小类型范围，告诉 TS 这个元素一定是 ToolResultBlockParam
                (c): c is ToolResultBlockParam =>
                  c.type === 'tool_result' && c.tool_use_id === block.id,
              )
            : undefined

        // 组装工具信息对象
        return {
          name: block.name,           // 工具名称
          input: block.input,         // 工具输入参数
          output:
            resultContent && 'content' in resultContent
              ? resultContent.content  // 工具输出内容（如果有）
              : null,                  // 否则为 null
        }
      })

      // === 步骤3：异步触发摘要生成，不阻塞后续的 API 调用 ===

      // generateToolUseSummary 是一个异步函数，可能调用 Haiku 模型来生成摘要
      // 用 .then().catch() 链处理，即使出错也返回 null 而不抛异常
      nextPendingToolUseSummary = generateToolUseSummary({
        tools: toolInfoForSummary,        // 工具调用和结果信息
        signal: toolUseContext.abortController.signal,  // 取消信号
        isNonInteractiveSession: toolUseContext.options.isNonInteractiveSession,  // 是否非交互会话
        lastAssistantText,                // 助手最后的文本（作为摘要的上下文）
      })
        // 摘要生成成功后，包装成标准消息格式
        .then(summary => {
          if (summary) {
            return createToolUseSummaryMessage(summary, toolUseIds)
          }
          return null
        })
        // 出错时静默处理，返回 null 不影响主流程
        .catch(() => null)
    }

    // ▼▼▼ 阶段 7：工具执行期间的中断 / 防继续检查 ▼▼▼
    // We were aborted during tool calls
    if (toolUseContext.abortController.signal.aborted) {
      // 进入"请求已被中止"分支
      // 在 Claude Code 的 query 循环里，abortController.signal 是取消信号
      // 如果用户按 Ctrl+C、前端取消、或者上游主动 abort，signal.aborted 会变成 true
      // 这里表示：工具执行过程中，本轮请求已经被取消，需要走中断退出路径

      // chicago MCP: auto-unhide + lock release when aborted mid-tool-call.
      // This is the most likely Ctrl+C path for CU (e.g. slow screenshot).
      // Main thread only — see stopHooks.ts for the subagent rationale.
      if (feature('CHICAGO_MCP') && !toolUseContext.agentId) {
        // 如果开启了 CHICAGO_MCP 特性开关，并且当前不是子 Agent
        // CHICAGO_MCP 是 Claude Code 内部的一个 Computer Use 相关特性开关
        // !toolUseContext.agentId 表示当前是主线程/主 Agent，不是 subagent
        // 子 Agent 的清理逻辑在 stopHooks.ts 里单独处理，所以这里要排除

        try {
          const { cleanupComputerUseAfterTurn } = await import(
            './utils/computerUse/cleanup.js'
          )
          // 动态导入 cleanup 模块，并调用 cleanupComputerUseAfterTurn
          // 作用：在工具调用被中断时，自动释放 Computer Use 相关的锁、隐藏状态或屏幕控制资源
          // 比如截图、鼠标控制、屏幕会话如果还没释放，这里会做兜底清理

          await cleanupComputerUseAfterTurn(toolUseContext)
          // 传入当前 toolUseContext，让清理函数知道要清理哪一次工具调用的状态
        } catch {
          // Failures are silent — this is dogfooding cleanup, not critical path
          // 清理失败不抛异常，也不影响主流程
          // 因为这是实验性/内部兜底清理，不是关键路径
        }
      }

      // Skip the interruption message for submit-interrupts — the queued
      // user message that follows provides sufficient context.
      if (toolUseContext.abortController.signal.reason !== 'interrupt') {
        // 如果中止原因不是 'interrupt'，才需要产出用户中断提示消息
        // signal.reason 是 AbortSignal 上携带的中止原因
        // 'interrupt' 通常表示用户主动提交中断，比如重新提交新指令
        // 这种情况下，后面马上会有一条新的用户消息进入队列，所以不需要额外生成中断提示

        yield createUserInterruptionMessage({
          toolUse: true,
        })
        // 产出一条"用户中断了工具执行"的消息
        // 因为 query 是 async generator，yield 会把事件流式返回给上层
        // toolUse: true 表示这次中断发生在工具执行阶段
      }

      // Check maxTurns before returning when aborted
      const nextTurnCountOnAbort = turnCount + 1
      // 计算"如果继续下一轮"时的轮次计数
      // 即使被中止，也要检查是否已经超出最大轮次限制

      if (maxTurns && nextTurnCountOnAbort > maxTurns) {
        // 如果设置了 maxTurns，并且下一轮计数超过上限
        // 说明这次中止同时也意味着轮次耗尽

        yield createAttachmentMessage({
          type: 'max_turns_reached',
          maxTurns,
          turnCount: nextTurnCountOnAbort,
        })
        // 产出一条附件消息，告诉上层"已达到最大轮次"
        // 这样 UI 或上层逻辑可以展示 max_turns_reached 提示
      }

      return { reason: 'aborted_tools' }
      // 返回终端状态，表示本轮 query 因为"工具执行阶段被中止"而结束
      // 上层 queryLoop 会根据这个 reason 决定是否继续下一轮，还是直接退出
    }

    // If a hook indicated to prevent continuation, stop here
    if (shouldPreventContinuation) {
      // 如果前面工具结果中出现了 hook_stopped_continuation，说明 Hook 明确要求停止继续
      // 比如 Skill Hook、Stop Hook 或 PostToolUse Hook 返回了"不要继续"信号
      return { reason: 'hook_stopped' }
      // 返回 hook_stopped 终止原因，表示不是用户取消，而是 Hook 拦截了后续执行
    }

    if (tracking?.compacted) {
      // 如果 tracking 存在，并且本轮已经执行过自动压缩 compacted === true
      // tracking?.compacted 使用了可选链操作符：
      // 如果 tracking 是 null 或 undefined，整个表达式直接返回 undefined，不会抛空指针异常
      // 这在 Java 里需要写成 tracking != null && tracking.isCompacted()

      tracking.turnCounter++
      // 自动压缩轮次计数器 +1
      // 用于记录在当前 query 链中，已经发生了几次自动压缩

      logEvent('tengu_post_autocompact_turn', {
        // 上报埋点事件，记录自动压缩后的轮次信息
        // tengu_post_autocompact_turn 是内部事件名，用于监控和调试自动压缩效果

        turnId:
          tracking.turnId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        // 这里用了 TypeScript 的 as 类型断言
        // 告诉编译器：turnId 可以安全地当作 AnalyticsMetadata 类型使用
        // 这个超长类型名是一种"人工审计标记"，表示开发者已确认 turnId 不包含代码或文件路径
        // 这是为了防止敏感数据通过埋点泄露出去
        // Java 里没有这种编译期类型断言，只能靠运行时校验或注释约定

        turnCounter: tracking.turnCounter,

        queryChainId: queryChainIdForAnalytics,
        // 当前 query 链的唯一 ID，用于把多轮对话关联起来

        queryDepth: queryTracking.depth,
        // 当前 query 的递归/嵌套深度，用于监控是否出现异常深的调用链
      })
    }

    // Be careful to do this after tool calls are done, because the API
    // will error if we interleave tool_result messages with regular user messages.

    // Instrumentation: Track message count before attachments
    logEvent('tengu_query_before_attachments', {
      messagesForQueryCount: messagesForQuery.length,
      assistantMessagesCount: assistantMessages.length,
      toolResultsCount: toolResults.length,
      queryChainId: queryChainIdForAnalytics,
      queryDepth: queryTracking.depth,
    })

    // Get queued commands snapshot before processing attachments.
    // These will be sent as attachments so Claude can respond to them in the current turn.
    //
    // Drain pending notifications. LocalShellTask completions are 'next'
    // (when MONITOR_TOOL is on) and drain without Sleep. Other task types
    // (agent/workflow/framework) still default to 'later' — the Sleep flush
    // covers those. If all task types move to 'next', this branch could go.
    //
    // Slash commands are excluded from mid-turn drain — they must go through
    // processSlashCommand after the turn ends (via useQueueProcessor), not be
    // sent to the model as text. Bash-mode commands are already excluded by
    // INLINE_NOTIFICATION_MODES in getQueuedCommandAttachments.
    //
    // Agent scoping: the queue is a process-global singleton shared by the
    // coordinator and all in-process subagents. Each loop drains only what's
    // addressed to it — main thread drains agentId===undefined, subagents
    // drain their own agentId. User prompts (mode:'prompt') still go to main
    // only; subagents never see the prompt stream.
    // eslint-disable-next-line custom-rules/require-tool-match-name -- ToolUseBlock.name has no aliases
    const sleepRan = toolUseBlocks.some(b => b.name === SLEEP_TOOL_NAME)
    // 检查本轮是否执行过 Sleep 工具
    // toolUseBlocks 是本轮所有工具调用的列表
    // .some() 是数组方法：只要有一个元素满足条件就返回 true
    // 如果本轮调用了 Sleep 工具，sleepRan 为 true
    // Sleep 工具通常用于"等待一段时间再继续"，语义上表示"稍后再处理"

    const isMainThread =
      querySource.startsWith('repl_main_thread') || querySource === 'sdk'
    // 判断当前是否为主线程/主 Agent
    // querySource 标识本次 query 的来源
    // 如果来源以 'repl_main_thread' 开头，或等于 'sdk'，则认为是主线程
    // 主线程和子 Agent 在命令处理逻辑上有区别

    const currentAgentId = toolUseContext.agentId
    // 获取当前 Agent 的 ID
    // 如果是主线程，agentId 通常为 undefined 或 null
    // 如果是子 Agent，agentId 是该子 Agent 的唯一标识

    const queuedCommandsSnapshot = getCommandsByMaxPriority(
      sleepRan ? 'later' : 'next',
    ).filter(cmd => {
      // 从命令队列中按优先级取出一批待处理命令的快照
      // 如果本轮执行了 Sleep 工具，取 'later'（稍后处理）的命令
      // 否则取 'next'（下一个要处理）的命令
      // 这里取的是快照，避免后续队列变化影响当前轮次

      if (isSlashCommand(cmd)) return false
      // 过滤掉斜杠命令（如 /help、/clear 等）
      // 斜杠命令由其他路径处理，不在这里注入

      if (isMainThread) return cmd.agentId === undefined
      // 如果是主线程，只处理没有指定 agentId 的命令
      // 也就是说主线程只处理"全局命令"，不抢子 Agent 的专属命令

      // Subagents only drain task-notifications addressed to them — never
      // user prompts, even if someone stamps an agentId on one.
      return cmd.mode === 'task-notification' && cmd.agentId === currentAgentId
      // 子 Agent 只消费指向自己的 task-notification 类型命令
      // 即使有人在用户 prompt 上错误地标记了 agentId，子 Agent 也不会处理
      // 这样可以防止用户消息被错误地路由到子 Agent
    })

    // ▼▼▼ 阶段 8：附件注入（把排队消息/任务通知/记忆/技能建议塞进下一轮上下文）▼▼▼
    for await (const attachment of getAttachmentMessages(
      null,
      updatedToolUseContext,
      null,
      queuedCommandsSnapshot,
      [...messagesForQuery, ...assistantMessages, ...toolResults],
      querySource,
    )) {
      // 调用 getAttachmentMessages 生成附件消息
      // 这是一个 async generator，会流式产出多个附件
      // 参数说明：
      //   1. null — 第一个参数（此处未使用）
      //   2. updatedToolUseContext — 更新后的工具执行上下文
      //   3. null — 第三个参数（此处未使用）
      //   4. queuedCommandsSnapshot — 上面过滤出的待处理命令快照
      //   5. [...messagesForQuery, ...assistantMessages, ...toolResults]
      //      — 当前对话的完整历史，用展开运算符拼接三个数组
      //      messagesForQuery: 用户消息历史
      //      assistantMessages: 助手回复历史
      //      toolResults: 本轮工具执行结果
      //   6. querySource — 查询来源标识

      yield attachment
      // 将附件流式产出给调用方
      // 附件可能包括：排队命令提示、任务通知、记忆片段、技能建议等
      // yield 让上层能实时收到这些附件，比如在前端展示"有一条新通知"

      toolResults.push(attachment)
      // 同时将附件追加到 toolResults 中
      // 这样附件会被包含在下一轮发给模型的完整上下文中
      // 模型就能看到这些通知/建议，并据此做出响应
    }

    // Memory prefetch consume: only if settled and not already consumed on
    // an earlier iteration. If not settled yet, skip (zero-wait) and retry
    // next iteration — the prefetch gets as many chances as there are loop
    // iterations before the turn ends. readFileState (cumulative across
    // iterations) filters out memories the model already Read/Wrote/Edited
    // — including in earlier iterations, which the per-iteration
    // toolUseBlocks array would miss.
    /**
     * ═══════════════════════════════════════════════════════════════
     * 记忆预取（Memory Prefetch）的消费环节
     *
     * 背景：Agent 在后台提前发起了「记忆检索」异步任务（比如去用户的
     * 长期记忆库里查相关内容），不让主流程干等。这个任务句柄就是
     * pendingMemoryPrefetch，它带着一个 promise 慢慢在后台跑。
     *
     * 这里做的事：在本次迭代开始时检查——预取是否已经完成？
     * 完成了、而且还没被消费过，就把记忆结果注入到当前上下文中。
     * ═══════════════════════════════════════════════════════════════
     */
    if (
      // 三个条件同时满足才消费，缺一不可：
      pendingMemoryPrefetch &&                              // ① 存在预取任务（本轮确实发起过记忆检索）
      pendingMemoryPrefetch.settledAt !== null &&           // ② 已结算完成（settledAt 被赋了时间戳；
                                                            //    null 表示还在后台跑，不能提前消费）
      pendingMemoryPrefetch.consumedOnIteration === -1      // ③ 从未被消费过（-1 是"未消费"哨兵值，
                                                            //    防止同一段记忆在多轮循环里被重复注入）
    ) {
      // 等 promise 出结果，并过滤掉重复的记忆附件：
      // readFileState 记录了本会话已经读过哪些文件，
      // 凡是和已读内容重复的记忆片段在这里被剔除，避免上下文重复浪费 token
      const memoryAttachments = filterDuplicateMemoryAttachments(
        await pendingMemoryPrefetch.promise,
        toolUseContext.readFileState,
      )

      // 逐条把记忆附件包装成标准消息：
      // 1) yield 给生成器外层 → 消息流入对话/事件流，模型能"看到"这段记忆
      // 2) push 进 toolResults → 挂到本轮结果集合上，保证后续处理也能拿到
      for (const memAttachment of memoryAttachments) {
        const msg = createAttachmentMessage(memAttachment)
        yield msg
        toolResults.push(msg)
      }

      // 打上"已消费"标记：记录这次消费发生在第几轮迭代
      // （turnCount - 1：turnCount 在本轮已被自增，回退 1 对应真实迭代序号）
      // 赋值后 consumedOnIteration !== -1，
      // 上面的条件 ③ 就再也进不来，确保一段预取只消费一次
      pendingMemoryPrefetch.consumedOnIteration = turnCount - 1
    }



    // Inject prefetched skill discovery. collectSkillDiscoveryPrefetch emits
    // hidden_by_main_turn — true when the prefetch resolved before this point
    // (should be >98% at AKI@250ms / Haiku@573ms vs turn durations of 2-30s).
    /**
     * ═══════════════════════════════════════════════════════════════
     * 第一部分：技能预取（Skill Prefetch）的消费环节
     *
     * 和上一段「记忆预取」完全同构的模式：早些时候在后台发起了
     * 「技能发现检索」（查哪些 Skill 与当前对话相关），不让主流程
     * 干等；走到这里时收割结果。
     *
     * 注意条件是 && 两个对象都要存在：
     *   skillPrefetch        —— 负责执行检索的"收集器"（带收集方法）
     *   pendingSkillPrefetch —— 本轮实际发起的预取任务句柄
     * 两者缺一说明要么没装配收集器、要么本轮没发起预取，直接跳过。
     * ═══════════════════════════════════════════════════════════════
     */
    if (skillPrefetch && pendingSkillPrefetch) {
      // 收割预取结果：collectSkillDiscoveryPrefetch 内部会 await
      // 后台 promise，再按当前上下文筛选出"值得注入"的技能发现附件
      // （比如命中了某个 Skill 的名称/描述，提示模型接下来可以调用它）
      const skillAttachments =
        await skillPrefetch.collectSkillDiscoveryPrefetch(pendingSkillPrefetch)

      // 逐条包装成标准附件消息，双通道写出（与记忆附件同款套路）：
      //   yield msg          → 实时流入事件流/UI，模型能"看到"
      //   toolResults.push   → 进入本轮结果聚合，后续拼装上下文不丢
      for (const att of skillAttachments) {
        const msg = createAttachmentMessage(att)
        yield msg
        toolResults.push(msg)
      }
    }

    /**
     * ═══════════════════════════════════════════════════════════════
     * 第二部分：清理"已被消费"的命令队列条目
     *
     * 背景：用户/系统提交的命令（斜杠命令、@文件、后台任务通知等）
     * 会先进队列。其中两类命令在前面已经被"转换成附件"消费掉了：
     *   mode === 'prompt'            → 提示词命令已转成附件
     *   mode === 'task-notification' → 后台任务通知已转成附件
     * 既然内容已经进入上下文，队列里的原始条目就该删掉，
     * 否则下轮迭代会重复处理、重复注入。
     * ═══════════════════════════════════════════════════════════════
     */
    // Remove only commands that were actually consumed as attachments.
    // Prompt and task-notification commands are converted to attachments above.
    // ↑ 原注释点明"只删真正被消费过的"——其他 mode 的命令不在此列，
    //   继续留在队列里等后续流程处理
    const consumedCommands = queuedCommandsSnapshot.filter(
      cmd => cmd.mode === 'prompt' || cmd.mode === 'task-notification',
    )
    if (consumedCommands.length > 0) {
      for (const cmd of consumedCommands) {
        if (cmd.uuid) {
          // ① 记录已消费的 uuid：供上游对账/去重/防重放
          consumedCommandUuids.push(cmd.uuid)
          // ② 触发生命周期回调：告知订阅方"该命令已开始被处理"
          //    （lifecycle 事件链通常是 started → completed/failed）
          notifyCommandLifecycle(cmd.uuid, 'started')
        }
      }
      // 快照收集完 uuid、触发完回调后，整批从真实队列移除
      removeFromQueue(consumedCommands)
    }

    /**
     * ═══════════════════════════════════════════════════════════════
     * 第三部分：埋点（Instrumentation）
     *
     * 统计本轮 toolResults 里"文件被编辑"类附件的数量。
     * edited_text_file 附件代表：某个文件刚被工具修改过、
     * 其最新内容已作为附件注入上下文。
     * 这个计数用于遥测/指标上报（如平均每轮编辑多少个文件），
     * 不影响任何业务逻辑，属于纯观测代码。
     * ═════════════════════════════════════════════════════════════════
     */
    // Instrumentation: Track file change attachments after they're added
    const fileChangeAttachmentCount = count(
      toolResults,
      tr =>
        tr.type === 'attachment' && tr.attachment.type === 'edited_text_file',
    )


    logEvent('tengu_query_after_attachments', {
      totalToolResultsCount: toolResults.length,
      fileChangeAttachmentCount,
      queryChainId: queryChainIdForAnalytics,
      queryDepth: queryTracking.depth,
    })

    // Refresh tools between turns so newly-connected MCP servers become available
    /**
 * ═══════════════════════════════════════════════════════════════
 * 第一部分：刷新工具列表（Refresh Tools）
 *
 * 工具集不是永远不变的——MCP 服务器可能中途连上/断开、
 * 插件可能被启用/禁用。refreshTools 是一个可选的钩子函数，
 * 在每轮递归前调用它拿到"最新工具清单"。
 * ═══════════════════════════════════════════════════════════════
 */
    if (updatedToolUseContext.options.refreshTools) {
      // 调用钩子获取最新工具数组
      const refreshedTools = updatedToolUseContext.options.refreshTools()
      // 引用相等检查（!==）：钩子返回同一个数组引用时什么都不做；
      // 只有真的变了（新数组/新引用）才花代价重建 context 对象。
      // 这让"没变化"路径几乎零开销。
      if (refreshedTools !== updatedToolUseContext.options.tools) {
        updatedToolUseContext = {
          ...updatedToolUseContext,          // 保留 context 其余字段
          options: {
            ...updatedToolUseContext.options, // 保留 options 其余字段
            tools: refreshedTools,            // 只替换工具清单
          },
        }
      }
    }

    /**
     * 第二部分：附加查询追踪对象
     *
     * 浅拷贝 context，把 queryTracking（本轮查询的追踪器：
     * 记录耗时、token 用量、轮次等遥测数据）挂进去。
     * 下游所有通过 updatedToolUseContext 拿 context 的代码
     * 都能读写这个追踪器。
     */
    const toolUseContextWithQueryTracking = {
      ...updatedToolUseContext,
      queryTracking,
    }

    /**
     * 第三部分：轮次计数推进
     *
     * "turn（轮）"的定义就在这条注释里：每次手上已有工具结果、
     * 即将带着它们递归进入下一轮查询，就算一个 turn。
     * 它不是"用户发言次数"，而是 Agent 内部的"思考→行动→观察"循环次数。
     */
    // Each time we have tool results and are about to recurse, that's a turn
    const nextTurnCount = turnCount + 1

    /**
     * ═══════════════════════════════════════════════════════════════
     * 第四部分：周期性任务摘要（供 `claude ps` 等外部观测）
     *
     * 场景：一个 Agent 跑了 10 分钟还没结束，用户敲 `claude ps`
     * 想看"它到底在干嘛"。答案就来自这里周期性生成的任务摘要。
     *
     * 设计要点：
     * - 在轮次中途（mid-turn）触发，而不是等回合结束——
     *   长任务也能持续刷新"当前在做什么"
     * - maybeGenerateTaskSummary 内部自己节流（maybe = 到点了才真的生成）
     * - forkContextMessages 传入的是"截至当前的完整对话切片"：
     *   历史消息 + 本轮助手输出 + 本轮工具结果
     * ═══════════════════════════════════════════════════════════════
     */
    // Periodic task summary for `claude ps` — fires mid-turn so a
    // long-running agent still refreshes what it's working on. Gated
    // only on !agentId so every top-level conversation (REPL, SDK, HFI,
    // remote) generates summaries; subagents/forks don't.
    if (feature('BG_SESSIONS')) {
      // 两个条件：
      // ① !agentId → 只在"顶层会话"生成（REPL 交互、SDK 调用、
      //    HFI 后台任务、远程会话都算顶层）；subagent 和 fork 出来的
      //    分身有 agentId，不生成——否则几十个子 Agent 会刷屏摘要
      // ② shouldGenerateTaskSummary() → 距上次摘要已过阈值（时间/轮次）
      if (
        !toolUseContext.agentId &&
        taskSummaryModule!.shouldGenerateTaskSummary()
      ) {
        taskSummaryModule!.maybeGenerateTaskSummary({
          systemPrompt,
          userContext,
          systemContext,
          toolUseContext,
          forkContextMessages: [
            ...messagesForQuery,   // 送入模型的历史消息
            ...assistantMessages,  // 本轮助手的回复
            ...toolResults,        // 本轮全部工具结果（含前两段注入的附件）
          ],
        })
      }
    }

    /**
     * ═══════════════════════════════════════════════════════════════
     * 第五部分：最大轮次熔断（安全阀）
     *
     * 防止 Agent 陷入无限循环（比如工具一直失败一直重试）。
     * 超限时不抛异常，而是优雅退出：
     *   ① yield 一条 max_turns_reached 附件 → 用户在界面上能看到
     *      "为什么停了"，下游也能据此渲染提示
     *   ② return 终止生成器 → 结构化地告诉调用方终止原因和轮次数
     * ═══════════════════════════════════════════════════════════════
     */
    // Check if we've reached the max turns limit
    if (maxTurns && nextTurnCount > maxTurns) {
      yield createAttachmentMessage({
        type: 'max_turns_reached',
        maxTurns,                  // 配置的上限值（给 UI 展示用）
        turnCount: nextTurnCount,  // 实际到达的轮次
      })
      return { reason: 'max_turns', turnCount: nextTurnCount }
    }


    // ▼▼▼ 阶段 9：装配下一轮的状态，continue 回到循环顶部 ▼▼▼
    // messages = 之前的历史 + 本轮模型的回复 + 本轮工具的结果
    // 这个拼接顺序不能乱：API 要求 assistant(tool_use) 后面必须紧跟 user(tool_result)。
    queryCheckpoint('query_recursive_call')
    const next: State = {
      messages: [...messagesForQuery, ...assistantMessages, ...toolResults],
      toolUseContext: toolUseContextWithQueryTracking,
      autoCompactTracking: tracking,
      turnCount: nextTurnCount,
      maxOutputTokensRecoveryCount: 0,
      hasAttemptedReactiveCompact: false,
      pendingToolUseSummary: nextPendingToolUseSummary,
      maxOutputTokensOverride: undefined,
      stopHookActive,
      transition: { reason: 'next_turn' },
    }
    state = next
  } // while (true)
}
