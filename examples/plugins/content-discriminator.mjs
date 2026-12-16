// Example local LLM / heuristic adapter for discriminator.content slot (Ollama or vLLM at localhost)
export default function createContentDiscriminator() {
  const endpoint = process.env.WAYMARK_LOCAL_LLM_URL || 'http://127.0.0.1:11434/v1/chat/completions';
  const model = process.env.WAYMARK_LOCAL_LLM_MODEL || 'qwen2.5:1.5b';
  return {
    manifest: {
      id: 'discriminator.content.local-llm', version: '1.0.0', kind: 'discriminator',
      runtime: 'node', dataEgress: 'local-only',
      description: 'Scores candidate posts with a local Ollama/vLLM endpoint and falls back offline'
    },
    async scoreContent(input) {
      try {
        const res = await fetch(endpoint, {
          method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(1500),
          body: JSON.stringify({ model, messages: [{ role: 'user', content: `Score JSON {quality,humanLikeness,relevance,allowAction}: ${input.text.slice(0, 400)}` }] })
        });
        if (res.ok) {
          const parsed = JSON.parse((await res.json()).choices?.[0]?.message?.content ?? '{}');
          if (typeof parsed.quality === 'number') return { reasons: [], ...parsed };
        }
      } catch { /* offline fallback below */ }
      const lenOk = (input.text || '').trim().length >= 12;
      return { quality: lenOk ? 0.85 : 0.2, humanLikeness: 0.88, relevance: 0.8, allowAction: lenOk, reasons: lenOk ? [] : ['too short'] };
    },
    async invoke(input) { return this.scoreContent(input); }
  };
}
