export const EVALUATE_MAX_CHARS = 2_000_000;

export function shapeEvaluateResult(value: unknown, maxChars: number) {
  const result = value === undefined ? null : value;
  const resultLength = (JSON.stringify(result) ?? 'null').length;
  const limit = Math.max(1, Math.min(EVALUATE_MAX_CHARS, Math.floor(maxChars)));
  if (resultLength <= limit) return { resultLength, truncated: false, reply: { result } };
  const note = resultLength <= EVALUATE_MAX_CHARS
    ? `For a read-only script, retry with maxChars >= ${resultLength}. Do not replay side effects.`
    : `Return smaller parts, each at most ${EVALUATE_MAX_CHARS} JSON characters.`;
  return { resultLength, truncated: true, reply: { truncated: true, resultLength, limit, code: 'RESULT_TOO_LARGE', note } };
}
