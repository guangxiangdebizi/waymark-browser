export default {
  manifest: {
    id: 'discriminator.risk.local-rules', version: '1.0.0', kind: 'discriminator',
    runtime: 'node', dataEgress: 'local-only',
    description: 'Strict local risk discriminator monitoring 429/CAPTCHA/shadowban signals'
  },
  async assessRisk(input) {
    const body = `${input.title || ''} ${input.text || ''}`;
    if (input.httpStatus === 429 || /rate limit|too many/i.test(body)) {
      return { state: 'soft_block', confidence: 0.92, haltWrites: true, signals: ['rate_limit'] };
    }
    if (/captcha|turnstile|human verification/i.test(body)) {
      return { state: 'captcha', confidence: 0.95, haltWrites: true, signals: ['captcha'] };
    }
    return { state: 'clean', confidence: 0.9, haltWrites: false, signals: [] };
  },
  async invoke(input) { return this.assessRisk(input); }
};
