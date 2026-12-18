import crypto from 'node:crypto'

import { MODEL_RE } from './config.mjs'
import { invalid, isPlainObject, utf8Bytes } from './util.mjs'

const MAX_TOOL_NAME = 64
const TOOL_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/
const GEMINI_BUILTIN_TOOL_KEYS = new Set([
  'googleSearch',
  'google_search',
  'googleSearchRetrieval',
  'google_search_retrieval',
  'codeExecution',
  'code_execution',
  'urlContext',
  'url_context',
  'enterpriseWebSearch',
  'enterprise_web_search',
  'googleMaps',
  'google_maps',
  'retrieval',
])

function bad(message, code) {
  return invalid(message, code)
}

function asText(content, { allowImages = false } = {}) {
  if (content == null) return ''
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) throw bad('message content must be a string or an array of parts')
  const out = []
  for (const part of content) {
    if (typeof part === 'string') {
      out.push(part)
      continue
    }
    if (!isPlainObject(part)) throw bad('message part must be an object')
    if (typeof part.text === 'string') {
      out.push(part.text)
      continue
    }
    if (allowImages && (part.type === 'input_image' || part.image_url)) continue
    throw bad(`unsupported message part: ${String(part.type || 'unknown')}`, 'unsupported_part')
  }
  return out.join('')
}

function normalizeToolName(name) {
  if (typeof name !== 'string' || !TOOL_NAME_RE.test(name)) {
    throw bad(`tool name must match ${TOOL_NAME_RE}`, 'invalid_tool_name')
  }
  return name
}

function normalizeSchema(parameters) {
  if (parameters == null) return { type: 'object', properties: {} }
  if (!isPlainObject(parameters)) throw bad('tool parameters must be a JSON Schema object', 'invalid_tool_schema')
  return normalizeSchemaNode(parameters)
}

function normalizeSchemaNode(value) {
  if (Array.isArray(value)) return value.map(normalizeSchemaNode)
  if (!isPlainObject(value)) return value
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    if (key === 'type') {
      if (typeof item === 'string') out[key] = item.toLowerCase()
      else if (Array.isArray(item))
        out[key] = item.map((type) => (typeof type === 'string' ? type.toLowerCase() : type))
      else out[key] = item
      continue
    }
    out[key] = normalizeSchemaNode(item)
  }
  return out
}

function decodeArguments(raw) {
  if (raw == null || raw === '') return {}
  if (isPlainObject(raw)) return raw
  if (typeof raw !== 'string') throw bad('tool arguments must be a JSON string or object', 'invalid_tool_arguments')
  try {
    const parsed = JSON.parse(raw)
    if (!isPlainObject(parsed)) throw new Error('not an object')
    return parsed
  } catch {
    throw bad('tool arguments are not valid JSON', 'invalid_tool_arguments')
  }
}

const EFFORT_LEVELS = Object.freeze(['none', 'low', 'medium', 'high', 'xhigh', 'max'])

/** Returns a valid effort level, null when absent, or undefined when invalid. */
export function normalizeEffortLevel(value) {
  const level = String(value ?? '')
    .trim()
    .toLowerCase()
  if (!level) return null
  return EFFORT_LEVELS.includes(level) ? level : undefined
}

function effortFromBudget(value) {
  const budget = Number(value)
  if (!Number.isFinite(budget) || budget < 0) return null
  if (budget === 0) return 'none'
  if (budget <= 4096) return 'low'
  if (budget <= 16384) return 'medium'
  return 'high'
}

function parseThinkingEffort(thinking) {
  if (thinking == null) return null
  if (!isPlainObject(thinking)) throw bad('thinkingConfig must be an object', 'invalid_thinking_config')
  const levelRaw = thinking.thinkingLevel ?? thinking.thinking_level
  if (levelRaw != null) {
    const level = normalizeEffortLevel(levelRaw)
    if (level === undefined) {
      throw bad('thinkingLevel must be one of none|low|medium|high|xhigh|max', 'invalid_thinking_level')
    }
    return level
  }
  const budgetRaw = thinking.thinkingBudget ?? thinking.thinking_budget
  if (budgetRaw != null) return effortFromBudget(budgetRaw)
  return null
}

function openAIUnsupportedControls(body) {
  const fields = []
  if (body.n != null && body.n !== 1) fields.push('n')
  if (body.presence_penalty != null && body.presence_penalty !== 0) fields.push('presence_penalty')
  if (body.frequency_penalty != null && body.frequency_penalty !== 0) fields.push('frequency_penalty')
  if (isPlainObject(body.logit_bias) && Object.keys(body.logit_bias).length > 0) fields.push('logit_bias')
  if (body.logprobs === true) fields.push('logprobs')
  if (body.top_logprobs != null && body.top_logprobs !== 0) fields.push('top_logprobs')
  const responseFormat = body.response_format
  const plainTextFormat = isPlainObject(responseFormat) && responseFormat.type === 'text'
  if (responseFormat != null && !plainTextFormat) fields.push('response_format')
  if (body.seed != null) fields.push('seed')
  if (body.verbosity != null) fields.push('verbosity')
  if (body.service_tier != null) fields.push('service_tier')
  if (body.web_search_options != null) fields.push('web_search_options')
  if (body.parallel_tool_calls === false) fields.push('parallel_tool_calls')
  if (body.top_k != null) fields.push('top_k')
  if (Array.isArray(body.modalities) && !(body.modalities.length === 1 && body.modalities[0] === 'text')) {
    fields.push('modalities')
  }
  if (body.audio != null) fields.push('audio')
  if (isPlainObject(body.stream_options)) {
    for (const key of Object.keys(body.stream_options)) {
      if (key !== 'include_usage') fields.push(`stream_options.${key}`)
    }
  }
  return fields
}

/* ------------------------------------------------------------------ OpenAI */

export function parseOpenAI(body, config) {
  if (!isPlainObject(body)) throw bad('request body must be a JSON object')
  const model = body.model ?? config.model
  if (typeof model !== 'string' || !MODEL_RE.test(model)) throw bad('model is required', 'invalid_model')
  if (!Array.isArray(body.messages) || body.messages.length === 0) throw bad('messages must be a non-empty array')

  const system = []
  const messages = []
  for (const entry of body.messages) {
    if (!isPlainObject(entry)) throw bad('each message must be an object')
    const role = entry.role
    if (role === 'system' || role === 'developer') {
      system.push(asText(entry.content))
      continue
    }
    if (role === 'tool' || role === 'function') {
      if (typeof entry.tool_call_id !== 'string') throw bad('tool messages require tool_call_id')
      messages.push({
        role: 'tool',
        toolCallId: entry.tool_call_id,
        ...(typeof entry.name === 'string' && entry.name ? { name: entry.name } : {}),
        text: asText(entry.content),
      })
      continue
    }
    if (role === 'assistant') {
      const calls = Array.isArray(entry.tool_calls)
        ? entry.tool_calls.map((call) => {
            if (!isPlainObject(call) || !isPlainObject(call.function)) throw bad('assistant tool_calls are malformed')
            return {
              id: typeof call.id === 'string' ? call.id : '',
              name: normalizeToolName(call.function.name),
              arguments: decodeArguments(call.function.arguments),
            }
          })
        : []
      messages.push({ role: 'assistant', text: asText(entry.content), toolCalls: calls })
      continue
    }
    if (role === 'user') {
      messages.push({ role: 'user', text: asText(entry.content) })
      continue
    }
    throw bad(`unsupported message role: ${String(role)}`, 'unsupported_role')
  }

  const declaredResults = Array.isArray(body.tool_results)
    ? body.tool_results.map((result) => {
        if (!isPlainObject(result)) throw bad('tool_results entries must be objects')
        return {
          role: 'tool',
          toolCallId: String(result.tool_call_id ?? result.id ?? ''),
          text: String(result.content ?? ''),
          isError: result.is_error === true || result.isError === true,
        }
      })
    : []
  if (declaredResults.length) messages.push(...declaredResults)

  return {
    protocol: 'openai',
    model,
    stream: body.stream === true,
    system: system.join('\n\n').trim(),
    messages,
    tools: parseOpenAITools(body.tools),
    toolChoice: parseOpenAIToolChoice(body.tool_choice),
    maxTokens: pickInt(body.max_completion_tokens ?? body.max_tokens, 'max tokens'),
    temperature: pickNumber(body.temperature, 'temperature'),
    topP: pickNumber(body.top_p, 'top_p'),
    stop: parseStop(body.stop),
    effort: (() => {
      const raw = body.reasoning_effort ?? body.reasoning?.effort
      const level = normalizeEffortLevel(raw)
      if (level === undefined) {
        throw bad('reasoning_effort must be one of none|low|medium|high|xhigh|max', 'invalid_effort')
      }
      return level
    })(),
    streamIncludeUsage: isPlainObject(body.stream_options) && body.stream_options.include_usage === true,
    unsupportedControls: openAIUnsupportedControls(body),
  }
}

function parseOpenAITools(tools) {
  if (tools == null) return []
  if (!Array.isArray(tools)) throw bad('tools must be an array')
  return tools.map((tool) => {
    if (!isPlainObject(tool) || tool.type !== 'function' || !isPlainObject(tool.function)) {
      throw bad('only function tools are supported', 'unsupported_tool')
    }
    return {
      name: normalizeToolName(tool.function.name),
      description: String(tool.function.description || ''),
      parameters: normalizeSchema(tool.function.parameters),
    }
  })
}

function parseOpenAIToolChoice(choice) {
  if (choice == null) return 'auto'
  if (choice === 'auto' || choice === 'none' || choice === 'required') return choice
  if (isPlainObject(choice) && isPlainObject(choice.function)) {
    return { name: normalizeToolName(choice.function.name) }
  }
  throw bad('tool_choice is malformed', 'invalid_tool_choice')
}

function parseStop(stop) {
  if (stop == null) return []
  if (typeof stop === 'string') return [stop]
  if (Array.isArray(stop) && stop.every((item) => typeof item === 'string')) return stop.slice(0, 4)
  throw bad('stop must be a string or array of strings')
}

function pickInt(value, field, { min = 1, max = 1_000_000 } = {}) {
  if (value == null) return null
  if (!Number.isSafeInteger(value) || value < min || value > max) throw bad(`${field} is out of range`)
  return value
}

function pickNumber(value, field, { min = 0, max = 2 } = {}) {
  if (value == null) return null
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw bad(`${field} is out of range`)
  }
  return value
}

/* ------------------------------------------------------------------ Gemini */

export function parseGemini(body, config, modelFromPath) {
  if (!isPlainObject(body)) throw bad('request body must be a JSON object')
  const model = body.model ?? modelFromPath ?? config.model
  if (typeof model !== 'string' || !MODEL_RE.test(model)) throw bad('model is required', 'invalid_model')

  const contents = body.contents ?? (Array.isArray(body.messages) ? body.messages : null)
  if (!Array.isArray(contents) || contents.length === 0) throw bad('contents must be a non-empty array')

  const system = []
  const systemInstruction = body.systemInstruction ?? body.system_instruction
  if (systemInstruction) {
    const parts = isPlainObject(systemInstruction) ? systemInstruction.parts : systemInstruction
    system.push(asText(parts))
  }
  if (typeof body.system === 'string' && body.system.trim()) system.push(body.system)

  const messages = []
  let callSeq = 0
  const unresolvedCalls = []
  for (const entry of contents) {
    if (!isPlainObject(entry)) throw bad('each content must be an object')
    const role = entry.role === 'model' ? 'assistant' : entry.role
    const parts = Array.isArray(entry.parts) ? entry.parts : []
    const texts = []
    const toolCalls = []
    const toolResults = []
    let textAfterResponse = false
    for (const part of parts) {
      if (!isPlainObject(part)) throw bad('each part must be an object')
      if (typeof part.text === 'string') {
        if (toolResults.length > 0) textAfterResponse = true
        texts.push(part.text)
        continue
      }
      if (isPlainObject(part.functionCall)) {
        const call = part.functionCall
        const normalized = {
          id: typeof call.id === 'string' && call.id ? call.id : `call_${callSeq++}`,
          name: normalizeToolName(call.name),
          arguments: decodeArguments(call.args),
          resolved: false,
        }
        unresolvedCalls.push(normalized)
        toolCalls.push(normalized)
        continue
      }
      if (isPlainObject(part.functionResponse)) {
        // Text that precedes a tool result in the same content has no safe
        // ordering once the parts are flattened into messages; reject it
        // instead of silently dropping the user's words.
        if (texts.length > 0 && !textAfterResponse) {
          throw bad('text before a functionResponse is not supported in one content', 'unsupported_part')
        }
        const response = part.functionResponse
        const name = normalizeToolName(response.name)
        let id = typeof response.id === 'string' && response.id ? response.id : ''
        if (!id) {
          const match = [...unresolvedCalls].reverse().find((call) => !call.resolved && call.name === name)
          if (match) {
            match.resolved = true
            id = match.id
          } else {
            id = `call_${callSeq++}`
          }
        }
        toolResults.push({
          id,
          name,
          text: JSON.stringify(response.response ?? {}),
        })
        continue
      }
      throw bad(`unsupported part: ${Object.keys(part).join(',') || 'empty'}`, 'unsupported_part')
    }
    if (toolResults.length) {
      for (const result of toolResults) messages.push({ role: 'tool', ...result })
      // A client may append the next user prompt to the same content that
      // carries a functionResponse (for example "continue, allow all"). The
      // text is ordered after the tool result, so keep it as a user message
      // instead of dropping it with the tool branch.
      const trailingText = texts.join('')
      if (trailingText.trim()) messages.push({ role: 'user', text: trailingText })
      continue
    }
    if (role !== 'user' && role !== 'assistant') throw bad(`unsupported role: ${String(role)}`, 'unsupported_role')
    messages.push({
      role,
      text: texts.join(''),
      ...(toolCalls.length ? { toolCalls: toolCalls.map(({ resolved: _resolved, ...call }) => call) } : {}),
    })
  }

  const generation = body.generationConfig ?? body.generation_config ?? {}
  if (!isPlainObject(generation)) throw bad('generationConfig must be an object')
  const effort = parseThinkingEffort(generation.thinkingConfig ?? generation.thinking_config)
  const parsedTools = parseGeminiTools(body.tools)
  const systemText = system.join('\n\n').trim()
  const systemDecision =
    config?.systemPrompt === 'keep'
      ? { stripped: false, text: systemText, droppedChars: 0 }
      : stripNativeSystem(systemText)
  return {
    protocol: 'gemini',
    model,
    stream: false,
    system: systemDecision.text,
    systemDroppedChars: systemDecision.droppedChars,
    systemDropReason: systemDecision.reason,
    messages,
    tools: parsedTools.tools,
    toolWarnings: parsedTools.warnings,
    toolChoice: parseGeminiToolChoice(body.toolConfig ?? body.tool_config),
    maxTokens: pickInt(generation.maxOutputTokens ?? generation.max_output_tokens, 'maxOutputTokens'),
    temperature: pickNumber(generation.temperature, 'temperature'),
    topP: pickNumber(generation.topP ?? generation.top_p, 'topP'),
    stop: Array.isArray(generation.stopSequences) ? generation.stopSequences.slice(0, 4).map(String) : [],
    effort,
    streamIncludeUsage: false,
    unsupportedControls: geminiUnsupportedControls(body),
  }
}

/**
 * A standard agy client inlines its own copy of the agy system prompt (identity,
 * artifacts, skills, cli overrides, user_information) into `systemInstruction`.
 * The agy child we drive already renders that exact prompt natively, so sending
 * both doubles the prefix on every turn and costs tokens without adding
 * instructions. Drop the copy only when every top-level block is a known
 * agy-native block; anything custom (user memory, extra rules) keeps the whole
 * prompt untouched.
 */
export const NATIVE_SYSTEM_TAGS = Object.freeze([
  'identity',
  'artifacts',
  'conversation_transcript',
  'guidelines',
  'communication_style',
  'slash_commands',
  'messaging',
  'subagents',
  'skills',
  'cli_overrides',
  'user_information',
])

const NATIVE_SYSTEM_TAG_SET = new Set(NATIVE_SYSTEM_TAGS)
const BLOCK_OPEN_RE = /^<([a-zA-Z][\w-]*)>\s*$/
const BLOCK_CLOSE_RE = /^<\/([a-zA-Z][\w-]*)>\s*$/

export function stripNativeSystem(system) {
  const text = typeof system === 'string' ? system.trim() : ''
  if (!text) return { stripped: false, text, droppedChars: 0, reason: 'empty' }
  if (!text.startsWith('<identity>')) return { stripped: false, text, droppedChars: 0, reason: 'not-agy-native' }
  if (!/You are Antigravity/.test(text.slice(0, 512))) {
    return { stripped: false, text, droppedChars: 0, reason: 'not-agy-native' }
  }
  const lines = text.split('\n')
  const blocks = []
  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    const open = line.match(BLOCK_OPEN_RE)
    if (open) {
      const name = open[1]
      let depth = 1
      index += 1
      while (index < lines.length && depth > 0) {
        const inner = lines[index]
        if (BLOCK_OPEN_RE.test(inner) && BLOCK_OPEN_RE.exec(inner)[1] === name) depth += 1
        const close = inner.match(BLOCK_CLOSE_RE)
        if (close && close[1] === name) depth -= 1
        index += 1
      }
      if (depth !== 0) return { stripped: false, text, droppedChars: 0, reason: 'unbalanced' }
      blocks.push(name)
      continue
    }
    if (line.trim()) return { stripped: false, text, droppedChars: 0, reason: 'extra-text' }
    index += 1
  }
  if (blocks.length === 0) return { stripped: false, text, droppedChars: 0, reason: 'not-agy-native' }
  const foreign = blocks.filter((name) => !NATIVE_SYSTEM_TAG_SET.has(name))
  if (foreign.length > 0) {
    return { stripped: false, text, droppedChars: 0, reason: `foreign-blocks:${foreign.join(',')}` }
  }
  return { stripped: true, text: '', droppedChars: text.length, reason: 'agy-native' }
}

function parseGeminiTools(tools) {
  if (tools == null) return { tools: [], warnings: [] }
  if (!Array.isArray(tools)) throw bad('tools must be an array')
  const out = []
  const warnings = []
  for (const tool of tools) {
    if (!isPlainObject(tool)) throw bad('tool must be an object')
    const decls = tool.functionDeclarations ?? tool.function_declarations
    const builtins = Object.keys(tool).filter((key) => GEMINI_BUILTIN_TOOL_KEYS.has(key))
    if (builtins.length > 0) {
      warnings.push(
        `dropped built-in Gemini tool${builtins.length > 1 ? 's' : ''} ${builtins.join(', ')}; ` +
          'only functionDeclarations are bridged to the downstream client',
      )
    }
    if (decls == null) {
      if (builtins.length > 0) continue
      throw bad('only functionDeclarations are supported', 'unsupported_tool')
    }
    if (!Array.isArray(decls)) throw bad('only functionDeclarations are supported', 'unsupported_tool')
    for (const decl of decls) {
      if (!isPlainObject(decl)) throw bad('function declaration must be an object')
      out.push({
        name: normalizeToolName(decl.name),
        description: String(decl.description || ''),
        parameters: normalizeSchema(decl.parameters),
      })
    }
  }
  return { tools: out, warnings }
}

function parseGeminiToolChoice(toolConfig) {
  if (toolConfig == null) return 'auto'
  if (!isPlainObject(toolConfig)) throw bad('toolConfig must be an object', 'invalid_tool_choice')
  const config = toolConfig.functionCallingConfig
  if (config == null) return 'auto'
  if (!isPlainObject(config)) throw bad('functionCallingConfig must be an object', 'invalid_tool_choice')
  const mode = config.mode
  if (mode === 'NONE') return 'none'
  if (mode === 'ANY') return 'required'
  if (mode == null || mode === 'AUTO') return 'auto'
  throw bad('functionCallingConfig.mode must be AUTO, ANY, or NONE', 'invalid_tool_choice')
}

function geminiUnsupportedControls(body) {
  const fields = []
  const generation = body.generationConfig ?? body.generation_config
  if (isPlainObject(generation)) {
    for (const [key, value] of Object.entries(generation)) {
      if (
        [
          'maxOutputTokens',
          'max_output_tokens',
          'temperature',
          'topP',
          'top_p',
          'stopSequences',
          'thinkingConfig',
          'thinking_config',
        ].includes(key)
      ) {
        continue
      }
      if (key === 'candidateCount' && value === 1) continue
      if (value != null) fields.push(`generationConfig.${key}`)
    }
  }
  if (Array.isArray(body.safetySettings) && body.safetySettings.length > 0) fields.push('safetySettings')
  if (Array.isArray(body.safety_settings) && body.safety_settings.length > 0) fields.push('safety_settings')
  if (body.cachedContent != null && body.cachedContent !== '') fields.push('cachedContent')
  if (body.cached_content != null && body.cached_content !== '') fields.push('cached_content')
  const toolConfig = body.toolConfig ?? body.tool_config
  if (isPlainObject(toolConfig)) {
    const calling = toolConfig.functionCallingConfig
    if (isPlainObject(calling)) {
      if (Array.isArray(calling.allowedFunctionNames) && calling.allowedFunctionNames.length > 0) {
        fields.push('toolConfig.functionCallingConfig.allowedFunctionNames')
      }
      for (const key of Object.keys(calling)) {
        if (key !== 'mode' && key !== 'allowedFunctionNames') {
          fields.push(`toolConfig.functionCallingConfig.${key}`)
        }
      }
    }
    for (const key of Object.keys(toolConfig)) {
      if (key !== 'functionCallingConfig') fields.push(`toolConfig.${key}`)
    }
  }
  return fields
}

/* ------------------------------------------------------------------ Prompt */

/**
 * Renders the conversation into the single user message agy receives.
 *
 * `delta` sends only the newest user text: the resident agy session already
 * holds earlier turns, which is what a real Antigravity client looks like.
 * `replay` sends the whole transcript, used for a freshly spawned session that
 * has no memory yet (e.g. a stateless OpenAI client after a restart).
 */
export const DEFAULT_MAX_REPLAY_BYTES = 190_000

function utf8Prefix(text, maxBytes) {
  if (maxBytes <= 0) return ''
  const buffer = Buffer.from(text, 'utf8')
  if (buffer.length <= maxBytes) return text
  let end = maxBytes
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end -= 1
  return buffer.subarray(0, end).toString('utf8')
}

function utf8Suffix(text, maxBytes) {
  if (maxBytes <= 0) return ''
  const buffer = Buffer.from(text, 'utf8')
  if (buffer.length <= maxBytes) return text
  let start = buffer.length - maxBytes
  while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start += 1
  return buffer.subarray(start).toString('utf8')
}

export function truncateMiddle(text, maxBytes) {
  const value = String(text ?? '')
  if (utf8Bytes(value) <= maxBytes) return value
  if (maxBytes <= 0) return ''
  const marker = '\n...[truncated]...\n'
  const markerBytes = utf8Bytes(marker)
  if (maxBytes <= markerBytes + 32) return utf8Prefix(value, maxBytes)
  const remaining = maxBytes - markerBytes
  const head = Math.floor(remaining / 2)
  return `${utf8Prefix(value, head)}${marker}${utf8Suffix(value, remaining - head)}`
}

function replayBlocks(turn) {
  const blocks = []
  for (const message of turn.messages) {
    if (message.role === 'tool') {
      blocks.push({
        role: 'tool',
        text: `Tool result (${message.toolCallId || message.id || 'unknown'}): ${message.text.trim()}`,
      })
      continue
    }
    const label = message.role === 'assistant' ? 'Assistant' : 'User'
    const parts = []
    if (message.text.trim()) parts.push(`${label}: ${message.text.trim()}`)
    for (const call of message.toolCalls || []) {
      parts.push(`Assistant tool call (${call.id || 'unknown'}, ${call.name}): ${JSON.stringify(call.arguments ?? {})}`)
    }
    if (parts.length > 0) blocks.push({ role: message.role, text: parts.join('\n\n') })
  }
  return blocks
}

function composeReplay(blocks, used, tail, headText) {
  const tailIndexes = new Set(tail.map((item) => item.idx))
  let omitted = 0
  for (let index = 0; index < blocks.length; index += 1) {
    if (!used.has(index) && !tailIndexes.has(index)) omitted += 1
  }
  const parts = []
  if (headText) parts.push(headText)
  if (omitted > 0) parts.push(`[Earlier transcript omitted: ${omitted} messages]`)
  for (const item of tail) parts.push(item.text)
  return parts.join('\n\n')
}

function compactReplayBlocks(blocks, maxBytes) {
  if (blocks.length === 0 || maxBytes <= 0) return ''
  const full = blocks.map((block) => block.text).join('\n\n')
  if (utf8Bytes(full) <= maxBytes) return full
  if (blocks.length === 1) return truncateMiddle(blocks[0].text, maxBytes)

  const used = new Set()
  let headIdx = blocks.findIndex((block) => block.role === 'user')
  if (headIdx < 0) headIdx = 0
  if (headIdx === blocks.length - 1) return truncateMiddle(blocks[headIdx].text, maxBytes)
  const headLimit = Math.min(utf8Bytes(blocks[headIdx].text), Math.max(0, Math.floor(maxBytes * 0.35)))
  const headText = headLimit > 0 ? truncateMiddle(blocks[headIdx].text, headLimit) : ''
  if (headText) used.add(headIdx)

  const tail = []
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    if (used.has(index)) continue
    const text = blocks[index].text
    tail.unshift({ idx: index, text })
    if (utf8Bytes(composeReplay(blocks, used, tail, headText)) <= maxBytes) continue
    tail.shift()
    if (tail.length > 0) break
    const placeholder = [{ idx: index, text: '' }]
    const base = composeReplay(blocks, used, placeholder, headText)
    const available = maxBytes - utf8Bytes(base)
    if (available > 0) tail.unshift({ idx: index, text: truncateMiddle(text, available) })
    break
  }

  const out = composeReplay(blocks, used, tail, headText)
  return utf8Bytes(out) <= maxBytes ? out : truncateMiddle(out, maxBytes)
}

export function renderPrompt(
  turn,
  { mode = 'auto', hasSession = false, toolGuide = false, maxReplayBytes = DEFAULT_MAX_REPLAY_BYTES } = {},
) {
  const lastUser = [...turn.messages].reverse().find((message) => message.role === 'user')
  if (!lastUser) throw bad('a user message is required', 'missing_user_message')

  const useDelta = mode === 'delta' || (mode === 'auto' && hasSession)
  if (useDelta) {
    const text = lastUser.text.trim()
    if (!text) throw bad('the user message is empty', 'empty_prompt')
    return attachToolPolicy(turn, text, toolGuide)
  }

  const system = turn.system ? turn.system.trim() : ''
  const blocks = replayBlocks(turn)
  const body = blocks.map((block) => block.text).join('\n\n')
  const rendered = `${system}${system && body ? '\n\n' : ''}${body}`.trim()
  if (!rendered) throw bad('the prompt is empty', 'empty_prompt')
  if (utf8Bytes(rendered) > maxReplayBytes) {
    const guide = toolGuide ? renderToolGuide(turn.tools) : ''
    const reserve = guide ? utf8Bytes(guide) + 2 : 0
    const limit = Math.max(0, maxReplayBytes - reserve)
    const systemText = utf8Bytes(system) > limit ? truncateMiddle(system, limit) : system
    const bodyBudget = Math.max(0, limit - utf8Bytes(systemText) - (systemText ? 2 : 0))
    const compacted = compactReplayBlocks(blocks, bodyBudget)
    const truncated = `${systemText}${systemText && compacted ? '\n\n' : ''}${compacted}`.trim()
    return attachToolPolicy(turn, truncated || '...', toolGuide)
  }
  return attachToolPolicy(turn, rendered, toolGuide)
}

/**
 * Stable fingerprint of the declared tool set. The bridge guidance is only
 * re-injected when this changes, so a resident conversation keeps a
 * byte-identical prompt prefix and stays inside the upstream implicit cache.
 */
export function toolSignature(tools) {
  const normalized = (Array.isArray(tools) ? tools : []).map((tool) => [
    String(tool?.name || ''),
    tool?.parameters ?? null,
  ])
  return crypto.createHash('sha1').update(JSON.stringify(normalized)).digest('hex')
}

const TOOL_GUIDE_MAX_LISTED = 40
const TOOL_GUIDE_MAX_PARAMS = 12

function toolParameterNames(tool) {
  const properties = tool?.parameters?.properties
  if (!isPlainObject(properties)) return []
  return Object.keys(properties)
    .filter((name) => TOOL_NAME_RE.test(name))
    .slice(0, TOOL_GUIDE_MAX_PARAMS)
}

/**
 * Tells the model how to reach downstream tools without reading the bridge
 * descriptor files. A denied descriptor read costs a full extra planner round
 * (~10k uncached prompt tokens), so the meta-tool call shape and the declared
 * names are stated up front. Kept deterministic: same tool set, same bytes.
 */
export function renderToolGuide(tools) {
  const declared = Array.isArray(tools) ? tools : []
  if (declared.length === 0) return ''
  const lines = [
    'Tool access for this session goes through the vm2api MCP server only.',
    'To use one, call the meta tool call_mcp_tool with server_name "vm2api", tool_name set to exactly one name below, and arguments matching that tool.',
    'Do not read tool descriptor or schema files, and do not use built-in tools such as search_web or read_file: they are disabled here and will fail.',
  ]
  if (declared.length <= TOOL_GUIDE_MAX_LISTED) {
    lines.push('Available tools:')
    for (const tool of declared) {
      const params = toolParameterNames(tool)
      lines.push(`- ${tool.name}${params.length ? `(${params.join(', ')})` : '()'}`)
    }
  } else {
    lines.push(`Available tools: ${declared.map((tool) => tool.name).join(', ')}`)
  }
  return lines.join('\n')
}

function attachToolPolicy(turn, text, toolGuide = false) {
  let out = text
  if (turn.toolChoice === 'required') out = `${out}\n\nUse one of the available tools before answering.`
  else if (isPlainObject(turn.toolChoice) && turn.toolChoice.name) {
    out = `${out}\n\nUse the tool named ${turn.toolChoice.name} before answering.`
  }
  const guide = toolGuide ? renderToolGuide(turn.tools) : ''
  return guide ? `${out}\n\n${guide}` : out
}

/**
 * Splits a request tail into parked tool results plus any user text that a
 * client appended in the same request. A standard agy client can send
 * `functionResponse` and a fresh user prompt together, which used to leave the
 * tool results invisible to `trailingToolResults()` and produced a
 * `tool_results_required` loop.
 */
export function extractToolContinuation(turn) {
  const messages = Array.isArray(turn?.messages) ? turn.messages : []
  let index = messages.length - 1
  const followingUserMessages = []
  while (index >= 0 && messages[index].role === 'user') {
    const text = String(messages[index].text ?? '').trim()
    if (text) followingUserMessages.unshift(text)
    index -= 1
  }
  const toolResults = []
  while (index >= 0 && messages[index].role === 'tool') {
    const message = messages[index]
    toolResults.unshift({
      id: String(message.toolCallId || message.id || ''),
      ...(typeof message.name === 'string' && message.name ? { name: message.name } : {}),
      content: String(message.text ?? ''),
      isError: message.isError === true,
    })
    index -= 1
  }
  if (toolResults.length === 0) return { toolResults: [], followingUserMessages: [], kind: 'none' }
  return {
    toolResults,
    followingUserMessages,
    kind: followingUserMessages.length > 0 ? 'tools_with_user' : 'tools',
  }
}

/** Tool messages that form the tail of a request are continuations of a parked MCP call. */
export function trailingToolResults(turn) {
  const out = []
  for (let index = turn.messages.length - 1; index >= 0; index -= 1) {
    const message = turn.messages[index]
    if (message.role !== 'tool') break
    out.unshift({
      id: String(message.toolCallId || message.id || ''),
      ...(typeof message.name === 'string' && message.name ? { name: message.name } : {}),
      content: String(message.text ?? ''),
      isError: message.isError === true,
    })
  }
  return out
}

/* ---------------------------------------------------------------- Responses */

const AGY_USAGE_FIELDS = ['uncachedInput', 'cacheRead', 'cacheWrite', 'output', 'thinking']

function usageEntry(raw, keys) {
  for (const key of keys) {
    const value = raw[key]
    if (Number.isSafeInteger(value) && value >= 0) return { key, value }
  }
  return null
}

/**
 * Reads one raw agy usage frame as a cumulative process snapshot. A resident
 * agy child reports counters for its whole lifetime, so the frame must be
 * diffed against the previous frame from the same process before it is used
 * for billing or exposed to a downstream client.
 *
 * `present` distinguishes an explicit zero from a field the frame omitted. A
 * missing optional counter must not reset the cursor to zero.
 */
export function agyUsageSnapshot(raw) {
  if (!isPlainObject(raw)) return null
  const inputEntry = usageEntry(raw, ['input_tokens', 'inputTokens', 'promptTokenCount', 'prompt_tokens'])
  const outputEntry = usageEntry(raw, ['output_tokens', 'outputTokens', 'candidatesTokenCount', 'completion_tokens'])
  const cacheReadEntry = usageEntry(raw, [
    'cache_read_tokens',
    'cacheReadTokens',
    'cache_read_input_tokens',
    'cachedContentTokenCount',
  ])
  const cacheWriteEntry = usageEntry(raw, [
    'cache_creation_tokens',
    'cache_creation_input_tokens',
    'cacheWriteTokens',
    'cache_write_tokens',
  ])
  const thinkingEntry = usageEntry(raw, ['thinking_tokens', 'thinkingTokens', 'thoughtsTokenCount'])
  if (!inputEntry && !outputEntry && !cacheReadEntry && !cacheWriteEntry && !thinkingEntry) return null

  const input = inputEntry?.value ?? null
  const cacheRead = cacheReadEntry?.value ?? null
  const cacheWrite = cacheWriteEntry?.value ?? null
  const output = outputEntry?.value ?? null
  const thinking = thinkingEntry?.value ?? null
  // Gemini/OpenAI prompt counts include cached tokens. Anthropic-style
  // input_tokens is the uncached remainder, so subtracting again would
  // under-bill the request.
  const inputIncludesCache = inputEntry?.key === 'promptTokenCount' || inputEntry?.key === 'prompt_tokens'
  const uncachedInput = inputIncludesCache
    ? input == null
      ? null
      : Math.max(0, input - (cacheRead ?? 0) - (cacheWrite ?? 0))
    : input

  return {
    values: {
      uncachedInput: uncachedInput ?? 0,
      cacheRead: cacheRead ?? 0,
      cacheWrite: cacheWrite ?? 0,
      output: output ?? 0,
      thinking: thinking ?? 0,
    },
    present: {
      uncachedInput: uncachedInput != null,
      cacheRead: cacheRead != null,
      cacheWrite: cacheWrite != null,
      output: output != null,
      thinking: thinking != null,
    },
    // AGY's output_tokens is the complete completion and already includes
    // thinking_tokens. Gemini's candidatesTokenCount is text-only, so the two
    // need different downstream composition rules.
    thinkingIncludedInOutput: outputEntry?.key !== 'candidatesTokenCount',
  }
}

/**
 * Converts one counter set into the normalized per-turn shape. `prompt`
 * always includes cached tokens; `completion` always includes thinking.
 */
export function composeAgyUsage(values, thinkingIncludedInOutput = true) {
  const int = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : 0)
  const uncachedInput = int(values?.uncachedInput)
  const cacheRead = int(values?.cacheRead)
  const cacheWrite = int(values?.cacheWrite)
  const output = int(values?.output)
  const thinking = int(values?.thinking)
  // An inclusive frame cannot report more thinking than completion tokens. If
  // that happens, fall back to the Gemini-style split instead of double
  // counting or producing negative candidates.
  const inclusive = thinkingIncludedInOutput !== false && output >= thinking
  const prompt = uncachedInput + cacheRead + cacheWrite
  const completion = inclusive ? output : output + thinking
  return {
    uncachedInput,
    cacheRead,
    cacheWrite,
    output,
    thinking,
    prompt,
    completion,
    // `input` is kept as the full prompt for existing callers; billing uses
    // `uncachedInput` and must not subtract cache a second time.
    input: prompt,
    total: prompt + completion,
    thinkingIncludedInOutput: inclusive,
  }
}

/**
 * Diffs a cumulative snapshot against the last committed cursor. A counter
 * that moves backwards is treated as a per-field reset, not as a whole-process
 * restart: resetting every field because one cache counter dipped would
 * re-bill the entire prompt.
 */
export function diffAgyUsage(snapshot, cursor = null) {
  const values = {}
  const next = isPlainObject(cursor) ? { ...cursor } : {}
  for (const field of AGY_USAGE_FIELDS) {
    if (!snapshot.present[field]) {
      values[field] = 0
      continue
    }
    const current = snapshot.values[field]
    const previous = Number.isSafeInteger(next[field]) && next[field] >= 0 ? next[field] : null
    values[field] = previous == null || current < previous ? current : current - previous
    next[field] = current
  }
  return { values, cursor: next }
}

/**
 * Parses and diffs a frame. Returns null when the frame carries no usage at
 * all, so the caller can keep its existing cursor untouched.
 */
export function consumeAgyUsage(raw, cursor = null) {
  const snapshot = agyUsageSnapshot(raw)
  if (!snapshot) return null
  const diff = diffAgyUsage(snapshot, cursor)
  return {
    usage: composeAgyUsage(diff.values, snapshot.thinkingIncludedInOutput),
    cursor: diff.cursor,
  }
}

/** Normalizes a single, already per-turn usage frame (tests and one-shot use). */
export function usageFromAgy(raw) {
  const snapshot = agyUsageSnapshot(raw)
  if (!snapshot) return null
  return composeAgyUsage(snapshot.values, snapshot.thinkingIncludedInOutput)
}

export function openAIUsage(usage) {
  if (!usage) return undefined
  const prompt = Number.isSafeInteger(usage.prompt) ? usage.prompt : Number(usage.input) || 0
  const completion = Number.isSafeInteger(usage.completion) ? usage.completion : Number(usage.output) || 0
  const out = {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: Number.isSafeInteger(usage.total) ? usage.total : prompt + completion,
  }
  if (usage.cacheRead > 0) out.prompt_tokens_details = { cached_tokens: usage.cacheRead }
  if (usage.thinking > 0) out.completion_tokens_details = { reasoning_tokens: usage.thinking }
  return out
}

export function geminiUsage(usage) {
  if (!usage) return undefined
  const prompt = Number.isSafeInteger(usage.prompt) ? usage.prompt : Number(usage.input) || 0
  const completion = Number.isSafeInteger(usage.completion)
    ? usage.completion
    : (Number(usage.output) || 0) + (Number(usage.thinking) || 0)
  const thinking = Number(usage.thinking) || 0
  const out = {
    promptTokenCount: prompt,
    // Gemini expects candidates and thoughts to be separate additive
    // components. AGY's output already contains thinking, so split it here.
    candidatesTokenCount: Math.max(0, completion - thinking),
    totalTokenCount: Number.isSafeInteger(usage.total) ? usage.total : prompt + completion,
  }
  if (usage.cacheRead > 0) out.cachedContentTokenCount = usage.cacheRead
  if (thinking > 0) out.thoughtsTokenCount = thinking
  return out
}

export function openAIToolCalls(calls) {
  return calls.map((call, index) => ({
    index,
    id: call.id,
    type: 'function',
    function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
  }))
}

export function openAIFinishReason(status, hasToolCalls) {
  if (hasToolCalls) return 'tool_calls'
  if (status === 'SUCCESS') return 'stop'
  if (status === 'CANCELED' || status === 'INTERRUPTED') return 'stop'
  return 'stop'
}

export function geminiFinishReason(status) {
  if (status === 'SUCCESS') return 'STOP'
  if (status === 'CANCELED' || status === 'INTERRUPTED') return 'OTHER'
  if (status === 'INVALID') return 'MALFORMED_FUNCTION_CALL'
  return 'OTHER'
}

export function sseEvent(data) {
  return `data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`
}

export { MAX_TOOL_NAME, TOOL_NAME_RE }
