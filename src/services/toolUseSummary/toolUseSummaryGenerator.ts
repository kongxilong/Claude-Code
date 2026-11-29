/**
 * ============================================================================
 *  【文件总览】src/services/toolUseSummary/toolUseSummaryGenerator.ts
 * ============================================================================
 *
 *  【一句话定位】
 *  本文件实现 toolUseSummaryGenerator.ts 的相关逻辑（属于 Agent 工具/服务层的一部分）。
 *
 *  【在架构中的位置】
 *  本文件属于「服务层」，被工具层或主循环（src/query.ts / src/QueryEngine.ts）在需要时调用，提供某一类底层能力（记忆/同步/限流/语音/钩子等）。
 *
 *  【本文件包含什么】
 *  主要导出/定义：GenerateToolUseSummaryParams、generateToolUseSummary
 *
 *  【TS 语法速查】（针对本文件实际用到的，逐条 Java 对照）
 *    · `?.` 可选链 ≈ Java 里 `obj != null ? obj.x : null`
 *    · `??` 空值合并 ≈ `a != null ? a : b`（注意与 `||` 区别：`??` 只在 null/undefined 时兜底，0 和 '' 不会被动替换）
 *    · `!` 非空断言（如 `x!`）≈ 强制类型转换，骗过编译器；运行时并不做检查，乱用会抛错
 *    · `as X` ≈ Java 的 `(X)obj` 强制转换
 *    · `type X = {...}` ≈ record，但 TS 是结构化（鸭子）类型：形状对得上就算同一类型，不要求显式 implements
 *    · `A | B` 联合类型 ≈ 受限的 sealed interface / 代数数据类型
 *    · `{...obj, k: v}` 展开 ≈ 生成新对象（不可变更新），原对象不变
 *    · `x is T` 类型谓词 ≈ Java 的 `instanceof` 模式守卫，用于收窄类型
 *    · `async function*` + `yield` + `for await` ≈ Java 的 Flux / 响应式流（一边产出一边消费）
 *    · `feature('X')` 是编译期开关（类似 #ifdef），不是运行时 if
 *    · `arr.at(-1)` 取最后一个元素（Java 没有，要 `arr.get(arr.size()-1)`）
 *    · 类型标注写在变量名**后面**（`x: string`），Java 写在前面（`String x`）——这是最容易看串行的地方
 *    · 箭头函数 `x => x.y` ≈ Java 的 lambda
 */

/**
 * Tool Use Summary Generator
 *
 * Generates human-readable summaries of completed tool batches using Haiku.
 * Used by the SDK to provide high-level progress updates to clients.
 */

import { E_TOOL_USE_SUMMARY_GENERATION_FAILED } from '../../constants/errorIds.js'
import { toError } from '../../utils/errors.js'
import { logError } from '../../utils/log.js'
import { jsonStringify } from '../../utils/slowOperations.js'
import { asSystemPrompt } from '../../utils/systemPromptType.js'
import { queryHaiku } from '../api/claude.js'

const TOOL_USE_SUMMARY_SYSTEM_PROMPT = `Write a short summary label describing what these tool calls accomplished. It appears as a single-line row in a mobile app and truncates around 30 characters, so think git-commit-subject, not sentence.

Keep the verb in past tense and the most distinctive noun. Drop articles, connectors, and long location context first.

Examples:
- Searched in auth/
- Fixed NPE in UserService
- Created signup endpoint
- Read config.json
- Ran failing tests`

type ToolInfo = {
  name: string
  input: unknown
  output: unknown
}

export type GenerateToolUseSummaryParams = {
  tools: ToolInfo[]
  signal: AbortSignal
  isNonInteractiveSession: boolean
  lastAssistantText?: string
}

/**
 * Generates a human-readable summary of completed tools.
 *
 * @param params - Parameters including tools executed and their results
 * @returns A brief summary string, or null if generation fails
 */
// 异步函数：根据本轮工具调用的输入输出，生成一段高层摘要
// 返回 string | null：成功返回摘要文本，失败或无工具时返回 null
export async function generateToolUseSummary({
  tools,           // 工具调用列表，每项包含 name、input、output
  signal,          // AbortSignal，用于取消请求
  isNonInteractiveSession,  // 是否是非交互式会话（如后台任务）
  lastAssistantText,        // 助手最后一条文本消息，作为摘要的上下文
}: GenerateToolUseSummaryParams): Promise<string | null> {
  // 如果没有工具被调用，直接返回 null，无需生成摘要
  if (tools.length === 0) {
    return null
  }

  try {
    // Build a concise representation of what tools did
    // 把每个工具调用格式化成简短的文本描述
    const toolSummaries = tools
      .map(tool => {
        // 输入参数截断到 300 字符，避免超长 JSON 撑爆 prompt
        const inputStr = truncateJson(tool.input, 300)
        // 输出结果同样截断到 300 字符
        const outputStr = truncateJson(tool.output, 300)
        // 拼成固定格式的文本块
        return `Tool: ${tool.name}\nInput: ${inputStr}\nOutput: ${outputStr}`
      })
      // 多个工具之间用空行分隔
      .join('\n\n')

    // 如果有助手最后一条文本消息，取其前 200 字符作为"用户意图"前缀
    // 这样 Haiku 能结合上下文理解这些工具调用是为了什么
    const contextPrefix = lastAssistantText
      ? `User's intent (from assistant's last message): ${lastAssistantText.slice(0, 200)}\n\n`
      : ''

    // 调用轻量模型 Haiku 生成摘要
    const response = await queryHaiku({
      // 系统提示词：定义摘要的格式和风格（如"用一句话概括工具执行结果"）
      systemPrompt: asSystemPrompt([TOOL_USE_SUMMARY_SYSTEM_PROMPT]),
      // 用户提示词：上下文 + 工具执行详情 + "Label:" 触发模型输出
      userPrompt: `${contextPrefix}Tools completed:\n\n${toolSummaries}\n\nLabel:`,
      signal,  // 传入取消信号，支持中途 abort
      options: {
        querySource: 'tool_use_summary_generation',  // 标记来源，用于监控和日志
        enablePromptCaching: true,   // 开启 prompt 缓存，节省 token
        agents: [],                  // 摘要生成不需要 Agent 能力
        isNonInteractiveSession,     // 透传会话类型
        hasAppendSystemPrompt: false, // 不追加默认系统提示词
        mcpTools: [],                // 不需要 MCP 工具
      },
    })

    // 从响应中提取所有文本块，拼接成完整字符串
    const summary = response.message.content
      .filter(block => block.type === 'text')  // 只保留文本块，过滤掉工具调用等
      .map(block => (block.type === 'text' ? block.text : ''))  // 提取 text 字段
      .join('')   // 拼接
      .trim()     // 去除首尾空白

    // 如果摘要为空字符串，返回 null；否则返回摘要文本

    return summary || null
  } catch (error) {
    // Log but don't fail - summaries are non-critical
    // 摘要生成失败不影响主流程 —— 摘要是"锦上添花"的功能
    const err = toError(error)
    err.cause = { errorId: E_TOOL_USE_SUMMARY_GENERATION_FAILED }
    logError(err)  // 记录日志用于监控
    return null    // 返回 null，上层会跳过摘要注入
  }
}

/**
 * Truncates a JSON value to a maximum length for the prompt.
 */
function truncateJson(value: unknown, maxLength: number): string {
  try {
    const str = jsonStringify(value)
    if (str.length <= maxLength) {
      return str
    }
    return str.slice(0, maxLength - 3) + '...'
  } catch {
    return '[unable to serialize]'
  }
}
