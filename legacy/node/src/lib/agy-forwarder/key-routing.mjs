export function isAgySelectedKey(req) {
  const record = req?.apiKeyRecord
  if (!record || req?.apiKeyKind !== 'managed' || record.group_type !== 'gemini') return false
  return record.gemini_channel === 'agy'
}

export function agyUsageRecord(usage) {
  if (!usage) return null
  const completion = Number(usage.completion)
  return {
    input_tokens: Number(usage.uncachedInput ?? usage.input) || 0,
    // Normalized usage carries the complete completion (including thinking).
    // Older/raw callers without it keep the add-the-components behavior.
    output_tokens: Number.isFinite(completion)
      ? completion
      : (Number(usage.output) || 0) + (Number(usage.thinking) || 0),
    cache_read_input_tokens: Number(usage.cacheRead) || 0,
    cache_creation_input_tokens: Number(usage.cacheWrite) || 0,
  }
}

export function agyRequestLogUsage(usage) {
  const billed = agyUsageRecord(usage)
  if (!billed) return null
  return {
    input_tokens: billed.input_tokens,
    output_tokens: billed.output_tokens,
    cache_read_tokens: billed.cache_read_input_tokens,
    cache_creation_tokens: billed.cache_creation_input_tokens,
    thinking_tokens: Number(usage.thinking) || 0,
    total_tokens: Number(usage.total) || 0,
  }
}
