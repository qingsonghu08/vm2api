export const CRAG_FEATURE_ENV = 'VM2API_CRAG_ENABLED'

/** Legacy CRAG is opt-in. Keeping the switch here avoids touching its implementation. */
export function cragEnabled(env = process.env) {
  return String(env?.[CRAG_FEATURE_ENV] ?? '').trim() === '1'
}

export function defaultGeminiChannel(env = process.env) {
  return cragEnabled(env) ? 'crag' : 'agy'
}

export function cragDisabledError() {
  return Object.assign(
    new Error('Legacy CRAG has been disabled. Use the Gemini AGY channel instead.'),
    { code: 'crag_disabled', status: 400 },
  )
}
