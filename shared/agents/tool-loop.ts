/** Max model↔tool round trips per user message (each round may run multiple tools). */
export const MAX_TOOL_ITERATIONS = 500

/** Injected when the tool loop cap is hit so the model summarizes instead of calling more tools. */
export const TOOL_LIMIT_SUMMARY_USER_MESSAGE =
  'You have reached the maximum tool calls for this turn. Do NOT call any more tools. '
  + 'Based on all tool results above, answer the user’s latest question in clear natural language. '
  + 'Include key facts and links from tool output. If output was truncated or incomplete, '
  + 'say what you found and what may still be missing.'
