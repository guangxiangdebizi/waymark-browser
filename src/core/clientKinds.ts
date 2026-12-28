/** MCP client names reported by the application. A name is for display, not proof of identity. */
export const additionalClients = {
  'qwen-code': { label: 'Qwen Code', color: '#6552D1', name: /^(?:qwen[-_ ]?(?:code|cli[-_ ]mcp[-_ ]client))(?:[-_ ].+)?$/i },
  'gemini-cli': { label: 'Gemini CLI', color: '#2761B2', name: /^(?:gemini[-_ ]?cli)(?:[-_ ].+)?$/i },
  'kiro': { label: 'Kiro', color: '#8249BC', name: /^(?:kiro)(?:[-_ ].+)?$/i },
  'antigravity': { label: 'Antigravity', color: '#2857AA', name: /^(?:(?:google[-_ ]?)?antigravity)(?:[-_ ].+)?$/i },
  'zed': { label: 'Zed', color: '#3A6580', name: /^(?:zed)(?:[-_ ].+)?$/i },
  'copilot-cli': { label: 'GitHub Copilot CLI', color: '#404858', name: /^(?:(?:github[-_ ]?)?copilot[-_ ]?(?:cli|developer))(?:[-_ ].+)?$/i },
  'opencode': { label: 'OpenCode', color: '#444B5A', name: /^(?:open[-_ ]?code)(?:[-_ ].+)?$/i },
  'windsurf': { label: 'Windsurf', color: '#13706C', name: /^(?:windsurf)(?:[-_ ].+)?$/i },
  'kimi-cli': { label: 'Kimi Code CLI', color: '#32425A', name: /^kimi(?:[-_ ]code)?[-_ ]cli(?:[-_ ].+)?$/i },
  'qoder': { label: 'Qoder CLI', color: '#207450', name: /^qoder(?:[-_ ].+)?$/i },
  'lm-studio': { label: 'LM Studio', color: '#6553AE', name: /^lm[-_ ]?studio(?:[-_ ].+)?$/i },
  'qwen-work': { label: 'QwenWork', color: '#5045BB', name: /^(?:qwen[-_ ]?work)(?:[-_ ].+)?$/i },
  'cherry-studio': { label: 'Cherry Studio', color: '#BE3653', name: /^(?:cherry[-_ ]?studio)(?:[-_ ].+)?$/i },
  'trae': { label: 'TRAE', color: '#167552', name: /^(?:trae)(?:[-_ ].+)?$/i },
  'codebuddy': { label: 'CodeBuddy', color: '#315ECD', name: /^(?:code[-_ ]?buddy)(?:[-_ ].+)?$/i },
  'cline': { label: 'Cline', color: '#435671', name: /^(?:cline)(?:[-_ ].+)?$/i },
};
export type AdditionalClient = keyof typeof additionalClients;
export const clientKinds = Object.keys(additionalClients) as AdditionalClient[];
