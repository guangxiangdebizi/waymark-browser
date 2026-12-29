import type { Found } from '../../src/assistant/recognise/index.js';

/**
 * What people paste, and what must come of it. The texts are the forms that programs and sites give out, read in their
 * sources and documentation; addresses and keys are invented, and made here so that no scanner takes them for real ones.
 */
const KEY = `sk-test-${'0'.repeat(40)}`;
export const hex = (length: number): string => 'a1b2c3d4e5f60718'.repeat(8).slice(0, length);
export const mix = (length: number): string => 'aB3dE5gH7jK9mN1pQ2rS'.repeat(8).slice(0, length);

/** One line for each provider that was found, so that the table reads like one. */
export const said = (one: Found): string => [one.from, one.provider, one.name || '-', one.api, one.baseUrl ?? '-', one.key ?? (one.masked ? 'masked' : one.keyName ? `kept as ${one.keyName}` : '-'), one.model ?? '-',
  one.sure ? 'sure' : 'unsure', ...one.missing.length ? [`asks for ${one.missing.join(' and ')}`] : [], ...one.between.length ? [`from ${one.between.map(({ id }) => id).join(' or ')}`] : [],
  ...Object.keys(one.headers).length ? [`with ${Object.keys(one.headers).join(' and ')}`] : []].join(' | ');

export const PASTED: readonly { name: string; text: string; found: readonly string[] }[] = [
  { name: 'claude-settings', text: `{
  "$schema": "https://json.schemastore.org/claude-code-settings.json",
  "env": {
    "ANTHROPIC_BASE_URL": "https://api.example.com",
    "ANTHROPIC_AUTH_TOKEN": "${KEY}",
    "ANTHROPIC_MODEL": "claude-sonnet-5-6",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL": "claude-haiku-5-5",
    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1"
  }
}`,
    found: [`json | other | api.example.com | anthropic | https://api.example.com | ${KEY} | claude-sonnet-5-6 | sure`] },
  { name: 'claude-settings-alias', text: `{
  "env": {
    "ANTHROPIC_BASE_URL": "https://api.example.com/anthropic",
    "ANTHROPIC_API_KEY": "${KEY}",
    "ANTHROPIC_DEFAULT_SONNET_MODEL": "example-chat[1m]",
    "ANTHROPIC_DEFAULT_OPUS_MODEL": "example-big[1m]"
  },
  "model": "sonnet"
}`,
    found: [`json | other | api.example.com | anthropic | https://api.example.com/anthropic | ${KEY} | example-chat | sure`] },
  { name: 'env-bash', text: `export ANTHROPIC_BASE_URL="https://api.example.com"
export ANTHROPIC_AUTH_TOKEN="${KEY}"
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`,
    found: [`env | other | api.example.com | anthropic | https://api.example.com | ${KEY} | - | sure`] },
  { name: 'env-powershell', text: `$env:ANTHROPIC_BASE_URL="https://api.example.com"
$env:ANTHROPIC_AUTH_TOKEN="${KEY}"
$env:CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`,
    found: [`env | other | api.example.com | anthropic | https://api.example.com | ${KEY} | - | sure`] },
  { name: 'env-cmd', text: `set ANTHROPIC_BASE_URL=https://api.example.com
set ANTHROPIC_AUTH_TOKEN=${KEY}
set CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`,
    found: [`env | other | api.example.com | anthropic | https://api.example.com | ${KEY} | - | sure`] },
  { name: 'env-setx', text: `setx ANTHROPIC_BASE_URL "https://api.example.com"
setx ANTHROPIC_AUTH_TOKEN ${KEY}`,
    found: [`env | other | api.example.com | anthropic | https://api.example.com | ${KEY} | - | sure`] },
  { name: 'env-dotnet', text: `[System.Environment]::SetEnvironmentVariable("ANTHROPIC_BASE_URL", "https://api.example.com", [System.EnvironmentVariableTarget]::User)
[System.Environment]::SetEnvironmentVariable("ANTHROPIC_AUTH_TOKEN", "${KEY}", [System.EnvironmentVariableTarget]::User)`,
    found: [`env | other | api.example.com | anthropic | https://api.example.com | ${KEY} | - | sure`] },
  { name: 'env-vscode', text: `{
  "claudeCode.selectedModel": "claude-sonnet-5-6",
  "claudeCode.environmentVariables": [
    { "name": "ANTHROPIC_BASE_URL", "value": "https://api.example.com" },
    { "name": "ANTHROPIC_AUTH_TOKEN", "value": "${KEY}" }, // trailing comma and comment are allowed here
  ]
}`,
    found: [`json | other | api.example.com | anthropic | https://api.example.com | ${KEY} | claude-sonnet-5-6 | sure`] },
  { name: 'codex-one-file', text: `model_provider = "OpenAI"
model = "gpt-6.1-sol"
review_model = "gpt-6.1-sol"

[model_providers.OpenAI]
name = "OpenAI"
base_url = "https://api.example.com/v1"
wire_api = "responses"
requires_openai_auth = false
experimental_bearer_token = "${KEY}"
http_headers = { "x-openai-actor-authorization" = "local-image-extension" }`,
    found: [`toml | other | api.example.com | openai-responses | https://api.example.com/v1 | ${KEY} | gpt-6.1-sol | sure | with x-openai-actor-authorization`] },
  { name: 'codex-two-files', text: `# ~/.codex/config.toml
model_provider = "OpenAI"
model = "gpt-6.1-sol"

[model_providers.OpenAI]
name = "OpenAI"
base_url = "https://api.example.com/v1"
wire_api = "responses"
requires_openai_auth = true

# ~/.codex/auth.json
{
  "OPENAI_API_KEY": "${KEY}"
}`,
    found: [`json | other | api.example.com | openai-responses | https://api.example.com/v1 | ${KEY} | gpt-6.1-sol | sure`] },
  { name: 'codex-env-key', text: `export SUB2API_API_KEY="${KEY}"

model_provider = "sub2api"
model = "gpt-6.1-sol"

[model_providers.sub2api]
name = "Sub2API"
base_url = "https://api.example.com/v1"
env_key = "SUB2API_API_KEY"
# experimental_bearer_token = "<real key>"
wire_api = "responses"`,
    found: [`toml | other | Sub2API | openai-responses | https://api.example.com/v1 | ${KEY} | gpt-6.1-sol | sure`] },
  { name: 'codex-old-chat', text: `model_provider = "example"
model = "example-chat"
preferred_auth_method = "apikey"

[model_providers.example]
name = "Example AI"
base_url = "https://api.example.com/v1"
wire_api = "chat"
env_key = "EXAMPLE_API_KEY"`,
    found: [`toml | other | Example AI | openai-chat | https://api.example.com/v1 | kept as EXAMPLE_API_KEY | example-chat | sure | asks for key`] },
  { name: 'codex-auth', text: `{
  "auth_mode": "apikey",
  "OPENAI_API_KEY": "${KEY}",
  "tokens": null,
  "last_refresh": null
}`,
    found: [`json | openai | OpenAI | openai-responses | https://api.openai.com/v1 | ${KEY} | - | sure`] },
  { name: 'cherry', text: `cherrystudio://providers/api-keys?v=1&data=eyJpZCI6Im5ldy1hcGkiLCJiYXNlVXJsIjoiaHR0cHM6Ly9hcGkuZXhhbXBsZS5jb20iLCJhcGlLZXkiOiJzay10ZXN0LTAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAifQ%3D%3D`,
    found: [`url | other | api.example.com | openai-chat | https://api.example.com/v1 | ${KEY} | - | unsure`] },
  { name: 'cherry-custom', text: `cherrystudio://providers/api-keys?v=1&data=eyJpZCI6ImN1c3RvbS1vcGVuYWkiLCJiYXNlVXJsIjoiaHR0cHM6Ly9hcGkuZXhhbXBsZS5jb20vdjEiLCJhcGlLZXkiOiJzay10ZXN0LTAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAiLCJuYW1lIjoi56S65L6L5b%2Br57q%2F5Lit6L2s56uZIiwidHlwZSI6Im9wZW5haSJ9`,
    found: [`url | other | 示例快线中转站 | openai-chat | https://api.example.com/v1 | ${KEY} | - | sure`] },
  { name: 'cherry-alphabet', text: `cherrystudio://providers/api-keys?v=1&data=eyJpZCI6ImN1c3RvbS1vcGVuYWkiLCJiYXNlVXJsIjoiaHR0cHM6Ly9hcGkuZXhhbXBsZS5jb20vdjEiLCJhcGlLZXkiOiJzay10ZXN0LTAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAiLCJuYW1lIjoi56S65L6L5b_r57q-5Lit6L2s56uZIiwidHlwZSI6Im9wZW5haSJ9`,
    found: [`url | other | 示例快线中转站 | openai-chat | https://api.example.com/v1 | ${KEY} | - | sure`] },
  { name: 'ccswitch-claude', text: `ccswitch://v1/import?resource=provider&app=claude&name=My+Claude&endpoint=https%3A%2F%2Fapi.example.com&apiKey=${KEY}&model=claude-sonnet-5-6&homepage=https%3A%2F%2Fapi.example.com&enabled=true`,
    found: [`url | other | My Claude | anthropic | https://api.example.com | ${KEY} | claude-sonnet-5-6 | sure`] },
  { name: 'ccswitch-codex', text: `ccswitch://v1/import?resource=provider&app=codex&model=gpt-6.1-sol&name=Example+AI&homepage=https%3A%2F%2Fapi.example.com&endpoint=https%3A%2F%2Fapi.example.com&apiKey=${KEY}&configFormat=json&config=eyJjb25maWciOiJtb2RlbF9wcm92aWRlciA9IFwic3ViMmFwaVwiXG5tb2RlbCA9IFwiZ3B0LTYuMS1zb2xcIlxud2ViX3NlYXJjaCA9IFwibGl2ZVwiXG5cblttb2RlbF9wcm92aWRlcnMuc3ViMmFwaV1cbm5hbWUgPSBcIlN1YjJBUElcIlxuYmFzZV91cmwgPSBcImh0dHBzOi8vYXBpLmV4YW1wbGUuY29tXCJcbndpcmVfYXBpID0gXCJyZXNwb25zZXNcIlxucmVxdWlyZXNfb3BlbmFpX2F1dGggPSBmYWxzZVxuZXhwZXJpbWVudGFsX2JlYXJlcl90b2tlbiA9IFwic2stdGVzdC0wMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwXCJcbmh0dHBfaGVhZGVycyA9IHsgXCJ4LW9wZW5haS1hY3Rvci1hdXRob3JpemF0aW9uXCIgPSBcImxvY2FsLWltYWdlLWV4dGVuc2lvblwiIH1cbiJ9`,
    found: [`url | other | Example AI | openai-responses | https://api.example.com/v1 | ${KEY} | gpt-6.1-sol | sure | with x-openai-actor-authorization`] },
  { name: 'ccswitch-config-only', text: `ccswitch://v1/import?resource=provider&app=claude&name=Example+AI&configFormat=json&config=eyJlbnYiOnsiQU5USFJPUElDX0JBU0VfVVJMIjoiaHR0cHM6Ly9hcGkuZXhhbXBsZS5jb20iLCJBTlRIUk9QSUNfQVVUSF9UT0tFTiI6InNrLXRlc3QtMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMCIsIkFOVEhST1BJQ19NT0RFTCI6ImV4YW1wbGUtY2hhdCJ9fQ%3D%3D`,
    found: [`url | other | Example AI | anthropic | https://api.example.com | ${KEY} | example-chat | sure`] },
  { name: 'nextchat-raw', text: `https://app.nextchat.dev/#/?settings={"key":"${KEY}","url":"https://api.example.com"}`,
    found: [`url | other | api.example.com | openai-chat | https://api.example.com/v1 | ${KEY} | - | unsure`] },
  { name: 'nextchat-encoded', text: `https://app.nextchat.dev/#/?settings=%7B%22key%22:%22${KEY}%22,%22url%22:%22https://api.example.com%22%7D`,
    found: [`url | other | api.example.com | openai-chat | https://api.example.com/v1 | ${KEY} | - | unsure`] },
  { name: 'lobe-newapi', text: `https://chat-preview.lobehub.com/?settings={"keyVaults":{"openai":{"apiKey":"${KEY}","baseURL":"https%3A%2F%2Fapi.example.com/v1"}}}`,
    found: [`url | other | api.example.com | openai-chat | https://api.example.com/v1 | ${KEY} | - | sure`] },
  { name: 'lobe-own', text: `https://lobehub.com/?settings=%7B%22keyVaults%22:%7B%22openai%22:%7B%22apiKey%22:%22${KEY}%22,%22baseURL%22:%22https://api.example.com/v1%22%7D%7D%7D`,
    found: [`url | other | api.example.com | openai-chat | https://api.example.com/v1 | ${KEY} | - | sure`] },
  { name: 'opencat', text: `opencat://team/join?domain=https%3A%2F%2Fapi.example.com&token=${KEY}`,
    found: [`url | other | api.example.com | openai-chat | https://api.example.com/v1 | ${KEY} | - | unsure`] },
  { name: 'ama', text: `ama://set-api-key?server=https%3A%2F%2Fapi.example.com&key=${KEY}`,
    found: [`url | other | api.example.com | openai-chat | https://api.example.com/v1 | ${KEY} | - | unsure`] },
  { name: 'deepchat', text: `deepchat://provider/install?v=1&data=eyJpZCI6Im5ldy1hcGkiLCJiYXNlVXJsIjoiaHR0cHM6Ly9hcGkuZXhhbXBsZS5jb20iLCJhcGlLZXkiOiJzay10ZXN0LTAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAifQ%3D%3D`,
    found: [`url | other | api.example.com | openai-chat | https://api.example.com/v1 | ${KEY} | - | unsure`] },
  { name: 'deepchat-type', text: `deepchat://provider/install?v=1&data=eyJuYW1lIjoiRXhhbXBsZSBBSSIsInR5cGUiOiJvcGVuYWktY29tcGxldGlvbnMiLCJiYXNlVXJsIjoiaHR0cHM6Ly9hcGkuZXhhbXBsZS5jb20vdjEiLCJhcGlLZXkiOiJzay10ZXN0LTAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAifQ%3D%3D`,
    found: [`url | other | Example AI | openai-chat | https://api.example.com/v1 | ${KEY} | - | sure`] },
  { name: 'chatbox', text: `chatbox://provider/import?config=eyJpZCI6ImV4YW1wbGUtYWkiLCJuYW1lIjoiRXhhbXBsZSBBSSIsInR5cGUiOiJvcGVuYWkiLCJzZXR0aW5ncyI6eyJhcGlIb3N0IjoiaHR0cHM6Ly9hcGkuZXhhbXBsZS5jb20iLCJhcGlLZXkiOiJzay10ZXN0LTAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAiLCJtb2RlbHMiOlt7Im1vZGVsSWQiOiJleGFtcGxlLWNoYXQiLCJuaWNrbmFtZSI6IkV4YW1wbGUgQ2hhdCJ9XX19`,
    found: [`url | other | Example AI | openai-chat | https://api.example.com/v1 | ${KEY} | example-chat | sure`] },
  { name: 'chatbox-json', text: `{
  "id": "example-ai",
  "name": "Example AI",
  "type": "openai",
  "settings": {
    "apiHost": "https://api.example.com",
    "apiKey": "${KEY}",
    "models": [
      {
        "modelId": "example-chat",
        "nickname": "Example Chat"
      }
    ]
  }
}`,
    found: [`json | other | Example AI | openai-chat | https://api.example.com/v1 | ${KEY} | example-chat | sure`] },
  { name: 'aionui', text: `aionui://provider/add?v=1&data=eyJwbGF0Zm9ybSI6Im5ldy1hcGkiLCJiYXNlVXJsIjoiaHR0cHM6Ly9hcGkuZXhhbXBsZS5jb20iLCJhcGlLZXkiOiJzay10ZXN0LTAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAifQ%3D%3D`,
    found: [`url | other | api.example.com | openai-chat | https://api.example.com/v1 | ${KEY} | - | unsure`] },
  { name: 'aionui-plain', text: `aionui://add-provider?name=Example+AI&base_url=https%3A%2F%2Fapi.example.com&api_key=${KEY}`,
    found: [`url | other | Example AI | openai-chat | https://api.example.com/v1 | ${KEY} | - | unsure`] },
  { name: 'aqbot', text: `aqbot://providers?name=New%20API&baseurl=https%3A%2F%2Fapi.example.com&apikey=${KEY}&type=openai`,
    found: [`url | other | New API | openai-chat | https://api.example.com/v1 | ${KEY} | - | sure`] },
  { name: 'astrlink', text: `astrlink://v1/providers/import?kind=newapi&name=Example+AI+-+my+key&base_url=https%3A%2F%2Fapi.example.com&api_key=${KEY}&models=example-chat%2Cexample-coder`,
    found: [`url | other | Example AI - my key | openai-chat | https://api.example.com/v1 | ${KEY} | example-chat | sure`] },
  { name: 'ccr', text: `ccr://provider?name=Example+AI&base_url=https%3A%2F%2Fapi.example.com%2Fv1&api_key=${KEY}&protocol=openai_chat_completions&models=example-chat%2Cexample-coder`,
    found: [`url | other | Example AI | openai-chat | https://api.example.com/v1 | ${KEY} | example-chat | sure`] },
  { name: 'ccr-payload', text: `ccr://provider?payload=eyJuYW1lIjoiRXhhbXBsZSBBSSIsImJhc2VfdXJsIjoiaHR0cHM6Ly9hcGkuZXhhbXBsZS5jb20vdjEiLCJhcGlfa2V5Ijoic2stdGVzdC0wMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwIiwicHJvdG9jb2wiOiJvcGVuYWlfY2hhdF9jb21wbGV0aW9ucyIsIm1vZGVscyI6WyJleGFtcGxlLWNoYXQiLCJleGFtcGxlLWNvZGVyIl19`,
    found: [`url | other | Example AI | openai-chat | https://api.example.com/v1 | ${KEY} | example-chat | sure`] },
  { name: 'aiaw', text: `https://aiaw.app/set-provider?provider={"type":"openai","settings":{"apiKey":"${KEY}","baseURL":"https%3A%2F%2Fapi.example.com/v1","compatibility":"strict"}}`,
    found: [`url | other | api.example.com | openai-chat | https://api.example.com/v1 | ${KEY} | - | sure`] },
  { name: 'ai-provider', text: `ai-provider:v1:eyJ0eXBlIjoib3BlbmFpIiwibmFtZSI6IkV4YW1wbGUgQUkiLCJhcGlLZXkiOiJzay10ZXN0LTAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAiLCJiYXNlVXJsIjoiaHR0cHM6Ly9hcGkuZXhhbXBsZS5jb20vdjEifQ==`,
    found: [`url | other | Example AI | openai-chat | https://api.example.com/v1 | ${KEY} | - | sure`] },
  { name: 'jump', text: `https://relay.example.com/jump?url=ama%3A%2F%2Fset-api-key%3Fserver%3Dhttps%3A%2F%2Fapi.example.com%26key%3D${KEY}`,
    found: [`url | other | api.example.com | openai-chat | https://api.example.com/v1 | ${KEY} | - | unsure`] },
  { name: 'dotenv-openai', text: `# OpenAI compatible
OPENAI_API_KEY=${KEY}
OPENAI_BASE_URL=https://api.example.com/v1
OPENAI_MODEL=example-chat   # main model`,
    found: [`env | other | api.example.com | openai-chat | https://api.example.com/v1 | ${KEY} | example-chat | unsure`] },
  { name: 'env-gemini', text: `export GOOGLE_GEMINI_BASE_URL="https://api.example.com"
export GEMINI_API_KEY="${KEY}"
export GEMINI_MODEL="gemini-2.0-flash"  # 如果你有 Gemini 3 权限可以填：gemini-3-pro-preview`,
    found: [`env | other | api.example.com | openai-chat | https://api.example.com/v1 | ${KEY} | gemini-2.0-flash | unsure`] },
  { name: 'openwebui-lists', text: `OPENAI_API_BASE_URLS="https://api.openai.com/v1;https://api.example.com/v1"
OPENAI_API_KEYS="sk-test-first-000000000000000000000000000000;${KEY}"`,
    found: [`env | openai | OpenAI | openai-responses | https://api.openai.com/v1 | sk-test-first-000000000000000000000000000000 | - | sure`,
      `env | other | api.example.com | openai-chat | https://api.example.com/v1 | ${KEY} | - | unsure`] },
  { name: 'opencode-v1', text: `{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "example": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Example AI",
      "options": { "baseURL": "https://api.example.com/v1", "apiKey": "${KEY}" },
      "models": { "example-chat": { "name": "Example Chat" } }
    }
  },
  "model": "example/example-chat"
}`,
    found: [`json | other | Example AI | openai-chat | https://api.example.com/v1 | ${KEY} | example-chat | sure`] },
  { name: 'opencode-v2', text: `{
  "$schema": "https://opencode.ai/config.json",
  "providers": {
    "example": {
      "name": "Example AI",
      "env": ["EXAMPLE_API_KEY"],
      "package": "@opencode/ai/providers/openai-compatible", // or "aisdk:@ai-sdk/openai-compatible"
      "settings": { "baseURL": "https://api.example.com/v1", "apiKey": "${KEY}" },
      "models": { "example-chat": { "name": "Example Chat" } },
    },
  },
  "model": "example/example-chat",
}`,
    found: [`json | other | Example AI | openai-chat | https://api.example.com/v1 | ${KEY} | example-chat | sure`] },
  { name: 'qwen-code', text: `{
  "modelProviders": {
    "openai": [
      { "id": "qwen3.8-max", "name": "qwen3.8-max (Example)", "baseUrl": "https://api.example.com/v1", "envKey": "EXAMPLE_API_KEY" }
    ]
  },
  "env": { "EXAMPLE_API_KEY": "${KEY}" },
  "security": { "auth": { "selectedType": "openai" } },
  "model": { "name": "qwen3.8-max" }
}`,
    found: [`json | other | qwen3.8-max (Example) | openai-chat | https://api.example.com/v1 | ${KEY} | qwen3.8-max | sure`] },
  { name: 'kimi-code', text: `default_model = "example/chat"

[providers.example]
type = "openai"
base_url = "https://api.example.com/v1"
api_key = "${KEY}"

[models."example/chat"]
provider = "example"
model = "example-chat"
max_context_size = 262144`,
    found: [`toml | other | api.example.com | openai-chat | https://api.example.com/v1 | ${KEY} | example-chat | sure`] },
  { name: 'grok-build', text: `[models]
default = "example-chat"

[model."example-chat"]
model = "example-chat"
base_url = "https://api.example.com/v1"
name = "Example AI"
api_key = "${KEY}"
api_backend = "chat_completions"`,
    found: [`toml | other | Example AI | openai-chat | https://api.example.com/v1 | ${KEY} | example-chat | sure`] },
  { name: 'continue-yaml', text: `name: My Config
version: 0.0.1
schema: v1
models:
  - name: Example AI
    provider: openai
    model: example-chat
    apiBase: https://api.example.com/v1
    apiKey: ${KEY}`,
    found: [`yaml | other | Example AI | openai-chat | https://api.example.com/v1 | ${KEY} | example-chat | sure`] },
  { name: 'aider-yaml', text: `openai-api-base: https://api.example.com/v1
openai-api-key: ${KEY}
model: openai/example-chat`,
    found: [`yaml | other | api.example.com | openai-chat | https://api.example.com/v1 | ${KEY} | example-chat | sure`] },
  { name: 'litellm', text: `model_list:
  - model_name: my-alias
    litellm_params:
      model: openai/example-chat
      api_base: https://api.example.com/v1
      api_key: os.environ/EXAMPLE_API_KEY
  - model_name: my-second
    litellm_params:
      model: anthropic/example-claude
      api_base: https://api.example.com
      api_key: ${KEY}
general_settings:
  master_key: sk-test-proxy-master-key-000000000000000000`,
    found: [`yaml | other | api.example.com | openai-chat | https://api.example.com/v1 | kept as EXAMPLE_API_KEY | example-chat | sure | asks for key`,
      `yaml | other | api.example.com | anthropic | https://api.example.com | ${KEY} | example-claude | sure`] },
  { name: 'zed', text: `{
  "language_models": {
    "openai_compatible": {
      "my-gateway": {
        "api_url": "https://api.example.com/v1",
        "available_models": [{ "name": "example-chat", "display_name": "Example Chat", "max_tokens": 128000 }],
      },
    },
  },
}`,
    found: [`json | other | api.example.com | openai-chat | https://api.example.com/v1 | kept as MY_GATEWAY_API_KEY | example-chat | sure | asks for key`] },
  { name: 'cline', text: `{
  "version": 1,
  "lastUsedProvider": "openai-compatible",
  "modes": {},
  "providers": {
    "openai-compatible": {
      "settings": { "provider": "openai-compatible", "apiKey": "${KEY}", "model": "example-chat", "baseUrl": "https://api.example.com/v1", "protocol": "openai-chat" },
      "updatedAt": "2026-12-28T00:00:00.000Z",
      "tokenSource": "manual"
    }
  }
}`,
    found: [`json | other | api.example.com | openai-chat | https://api.example.com/v1 | ${KEY} | example-chat | sure`] },
  { name: 'roo-code', text: `{
  "providerProfiles": {
    "currentApiConfigName": "default",
    "apiConfigs": {
      "default": { "id": "example01", "apiProvider": "openai", "openAiBaseUrl": "https://api.example.com/v1", "openAiApiKey": "${KEY}", "openAiModelId": "example-chat" },
      "backup": { "id": "example02", "apiProvider": "anthropic", "apiKey": "sk-test-second-00000000000000000000000000000", "anthropicBaseUrl": "https://api.example.com", "apiModelId": "claude-sonnet-5-6" }
    }
  },
  "globalSettings": {}
}`,
    found: [`json | other | api.example.com | openai-chat | https://api.example.com/v1 | ${KEY} | example-chat | sure`,
      `json | other | api.example.com | anthropic | https://api.example.com | sk-test-second-00000000000000000000000000000 | claude-sonnet-5-6 | sure`] },
  { name: 'factory', text: `{
  "customModels": [
    { "model": "example-chat", "displayName": "Example Chat", "baseUrl": "https://api.example.com/v1", "apiKey": "${KEY}", "provider": "generic-chat-completion-api", "maxOutputTokens": 16384 }
  ]
}`,
    found: [`json | other | Example Chat | openai-chat | https://api.example.com/v1 | ${KEY} | example-chat | sure`] },
  { name: 'newapi-connection', text: `{"_type":"newapi_channel_conn","key":"${KEY}","url":"https://api.example.com"}`,
    found: [`json | other | api.example.com | openai-chat | https://api.example.com/v1 | ${KEY} | - | unsure`] },
  { name: 'newapi-bulk', text: `my key	${KEY}
second key	sk-test-second-00000000000000000000000000000`,
    found: [`text | other | my key | openai-chat | - | ${KEY} | - | unsure | asks for baseUrl`,
      `text | other | second key | openai-chat | - | sk-test-second-00000000000000000000000000000 | - | unsure | asks for baseUrl`] },
  { name: 'panel-decoy', text: `将 OpenAI API 基础地址 https://api.openai.com 替换为 https://api.example.com，复制下面的密钥即可使用
${KEY}`,
    found: [`text | other | api.example.com | openai-chat | https://api.example.com/v1 | ${KEY} | - | unsure`] },
  { name: 'crs-copy', text: `export ANTHROPIC_BASE_URL="https://api.example.com/api"
export ANTHROPIC_AUTH_TOKEN="cr_0000000000000000000000000000000000000000000000000000000000000000"`,
    found: [`env | other | api.example.com | anthropic | https://api.example.com/api | cr_0000000000000000000000000000000000000000000000000000000000000000 | - | sure`] },
  { name: 'curl-chat', text: `curl https://api.example.com/v1/chat/completions \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer ${KEY}" \\
  -d '{"model":"example-chat","messages":[{"role":"user","content":"Say hello in one sentence."}]}'`,
    found: [`curl | other | api.example.com | openai-chat | https://api.example.com/v1 | ${KEY} | example-chat | sure`] },
  { name: 'curl-messages', text: `curl https://api.example.com/v1/messages \\
  -H "x-api-key: ${KEY}" \\
  -H "anthropic-version: 2023-06-01" \\
  -H "Content-Type: application/json" \\
  -d '{
       "model": "claude-sonnet-5-6",
       "max_tokens": 1024,
       "messages": [{ "role": "user", "content": "Hello" }]
     }'`,
    found: [`curl | other | api.example.com | anthropic | https://api.example.com | ${KEY} | claude-sonnet-5-6 | sure`] },
  { name: 'curl-gemini', text: `curl 'https://api.example.com/v1beta/models/gemini-3-flash-preview:generateContent?key=${KEY}' \\
  -H 'Content-Type: application/json' \\
  -d '{"contents":[{"parts":[{"text":"Hello"}]}]}'`,
    found: [`curl | other | api.example.com | openai-chat | https://api.example.com/v1 | ${KEY} | gemini-3-flash-preview | unsure`] },
  { name: 'python-openai', text: `from openai import OpenAI

client = OpenAI(
    base_url="https://api.example.com/v1",
    api_key="${KEY}",
)

completion = client.chat.completions.create(
    model="example-chat",
    messages=[{"role": "user", "content": "Hello"}],
)`,
    found: [`code | other | api.example.com | openai-chat | https://api.example.com/v1 | ${KEY} | example-chat | sure`] },
  { name: 'node-openai', text: `import OpenAI from 'openai'

const client = new OpenAI({
  baseURL: 'https://api.example.com/v1',
  apiKey: '${KEY}',
})

const completion = await client.chat.completions.create({
  model: 'example-chat',
  messages: [{ role: 'user', content: 'Hello' }],
})`,
    found: [`code | other | api.example.com | openai-chat | https://api.example.com/v1 | ${KEY} | example-chat | sure`] },
  { name: 'python-anthropic', text: `import anthropic

client = anthropic.Anthropic(
    base_url="https://api.example.com",
    api_key="${KEY}",
)

message = client.messages.create(
    model="claude-sonnet-5-6",
    max_tokens=1024,
    messages=[{"role": "user", "content": "Hello"}],
)`,
    found: [`code | other | api.example.com | anthropic | https://api.example.com | ${KEY} | claude-sonnet-5-6 | sure`] },
  { name: 'labelled-zh', text: `接口地址：https://api.example.com/v1
API 密钥：${KEY}
模型名称：example-chat、example-coder`,
    found: [`text | other | api.example.com | openai-chat | https://api.example.com/v1 | ${KEY} | example-chat | unsure`] },
  { name: 'labelled-table', text: `| Base URL | https://api.example.com/v1 |
| API Key  | ${KEY} |
| Model    | example-chat |`,
    found: [`text | other | api.example.com | openai-chat | https://api.example.com/v1 | ${KEY} | example-chat | unsure`] },
  { name: 'grokComment', text: `[models]
default = "example-chat"

[model."example-chat"]
model = "example-chat"
base_url = "https://api.example.com/v1"
api_backend = "chat_completions"
env_key = "XAI_API_KEY"   # or: api_key = "sk-${mix(48)}"  (not recommended)`,
    found: [`toml | other | api.example.com | openai-chat | https://api.example.com/v1 | sk-${mix(48)} | example-chat | sure`] },
  { name: 'commented', text: `# OPENAI_BASE_URL=https://api.openai.com/v1
OPENAI_BASE_URL=https://api.example.com/v1
OPENAI_API_KEY=sk-${mix(48)}`,
    found: [`env | other | api.example.com | openai-chat | https://api.example.com/v1 | sk-${mix(48)} | - | unsure`] },
  { name: 'spaces', text: `地址 https://api.example.com/v1 密钥 sk-${mix(48)} 模型 example-chat`,
    found: [`text | other | api.example.com | openai-chat | https://api.example.com/v1 | sk-${mix(48)} | example-chat | unsure`] },
  { name: 'table', text: `| 名称 | 地址 | 密钥 |
|---|---|---|
| 示例站 | https://api.example.com/v1 | sk-${mix(48)} |`,
    found: [`text | other | 示例站 | openai-chat | https://api.example.com/v1 | sk-${mix(48)} | - | unsure`] },
  { name: 'sharedKey', text: `OpenAI 接口：https://api.example.com/v1
Claude 接口：https://api.example.com/claude
Key：sk-${mix(48)}`,
    found: [`text | other | api.example.com | openai-chat | https://api.example.com/v1 | sk-${mix(48)} | - | unsure`,
      `text | other | api.example.com | anthropic | https://api.example.com/claude | sk-${mix(48)} | - | sure`] },
  { name: 'headers', text: `[model_providers.team]
base_url = "https://api.example.com/v1"
experimental_bearer_token = "sk-${mix(48)}"
wire_api = "chat"
http_headers = { "X-Team" = "blue", "Authorization" = "Bearer other" }`,
    found: [`toml | other | api.example.com | openai-chat | https://api.example.com/v1 | sk-${mix(48)} | - | sure | with x-team`] },
  { name: 'custom', text: `export ANTHROPIC_BASE_URL=https://api.example.com
export ANTHROPIC_AUTH_TOKEN=sk-${mix(48)}
export ANTHROPIC_CUSTOM_HEADERS="x-team: blue"`,
    found: [`env | other | api.example.com | anthropic | https://api.example.com | sk-${mix(48)} | - | sure | with x-team`] },
  { name: 'powershell', text: `$env:DASHSCOPE_API_KEY = 'sk-${hex(32)}'`,
    found: [`env | qwen | Qwen · 阿里云百炼 | openai-chat | https://dashscope.aliyuncs.com/compatible-mode/v1 | sk-${hex(32)} | - | sure`] },
  { name: 'cmdline', text: `set OPENAI_API_KEY=sk-${mix(48)}&& set OPENAI_BASE_URL=https://api.example.com/v1&& codex`,
    found: [`env | other | api.example.com | openai-chat | https://api.example.com/v1 | sk-${mix(48)} | - | unsure`] },
  { name: 'fish', text: `set -gx ANTHROPIC_BASE_URL https://api.example.com
set -gx ANTHROPIC_AUTH_TOKEN sk-${mix(48)}`,
    found: [`env | other | api.example.com | anthropic | https://api.example.com | sk-${mix(48)} | - | sure`] },
  { name: 'dify', text: `openai_api_key: sk-${mix(48)}
openai_api_base: https://api.example.com/v1`,
    found: [`yaml | other | api.example.com | openai-chat | https://api.example.com/v1 | sk-${mix(48)} | - | unsure`] },
  { name: 'arkPlan', text: `ARK_API_KEY=12345678-1234-1234-1234-1234567890ab
https://ark.cn-beijing.volces.com/api/coding/v3`,
    found: [`text | volcengine | 火山方舟 · 豆包 | openai-chat | https://ark.cn-beijing.volces.com/api/coding/v3 | 12345678-1234-1234-1234-1234567890ab | - | sure`] },
  { name: 'zhipuNamed', text: `智谱的 key ${hex(32)}.${mix(16)}`,
    found: [`text | zhipu | 智谱 · BigModel | openai-chat | https://open.bigmodel.cn/api/paas/v4 | ${hex(32)}.${mix(16)} | - | sure | asks for model`] },
  { name: 'requests', text: `import requests
r = requests.post("https://api.example.com/v1/chat/completions", headers={"Authorization": "Bearer sk-${mix(48)}"}, json={"model": "example-chat", "messages": []})`,
    found: [`code | other | api.example.com | openai-chat | https://api.example.com/v1 | sk-${mix(48)} | example-chat | sure`] },
  { name: 'pageAndAddress', text: `Get a key at https://docs.example.com/keys and use https://api.example.com/v1 with sk-${mix(48)}`,
    found: [`text | other | api.example.com | openai-chat | https://api.example.com/v1 | sk-${mix(48)} | - | unsure`] },
  { name: 'doubled', text: `https://api.example.com/v1/v1 sk-${mix(48)}`,
    found: [`text | other | api.example.com | openai-chat | https://api.example.com/v1 | sk-${mix(48)} | - | unsure`] },
  { name: 'exact', text: `https://api.example.com/proxy# sk-${mix(48)}`,
    found: [`text | other | api.example.com | openai-chat | https://api.example.com/proxy | sk-${mix(48)} | - | unsure`] },
  { name: 'proxyPath', text: `https://api.example.com/proxy sk-${mix(48)}`,
    found: [`text | other | api.example.com | openai-chat | https://api.example.com/proxy | sk-${mix(48)} | - | unsure`] },
  { name: 'ant', text: `sk-ant-api03-${mix(80)}`,
    found: [`key | anthropic | Anthropic · Claude | anthropic | https://api.anthropic.com | sk-ant-api03-${mix(80)} | - | sure`] },
  { name: 'groq', text: `gsk_${mix(52)}`,
    found: [`key | groq | Groq | openai-chat | https://api.groq.com/openai/v1 | gsk_${mix(52)} | - | sure`] },
  { name: 'gem', text: `AIza${mix(35)}`,
    found: [`key | gemini | Google Gemini | openai-chat | https://generativelanguage.googleapis.com/v1beta/openai | AIza${mix(35)} | - | sure`] },
  { name: 'or', text: `sk-or-v1-${hex(64)}`,
    found: [`key | openrouter | OpenRouter | openai-chat | https://openrouter.ai/api/v1 | sk-or-v1-${hex(64)} | - | sure`] },
  { name: 'xai', text: `xai-${mix(80)}`,
    found: [`key | xai | xAI · Grok | openai-chat | https://api.grok.com/v1 | xai-${mix(80)} | - | sure`] },
  { name: 'ds', text: `sk-${hex(32)}`,
    found: [`key | other | - | openai-chat | - | sk-${hex(32)} | - | unsure | asks for baseUrl | from deepseek or qwen or qwen-intl`] },
  { name: 'long', text: `sk-${mix(48)}`,
    found: [`key | other | - | openai-chat | - | sk-${mix(48)} | - | unsure | asks for baseUrl | from moonshot or openai or moonshot-intl`] },
  { name: 'plan', text: `sk-sp-${hex(32)}`,
    found: [`key | other | - | openai-chat | - | sk-sp-${hex(32)} | - | unsure | asks for baseUrl | from qwen or qwen-intl`] },
  { name: 'kimi', text: `sk-kimi-${mix(60)}`,
    found: [`key | other | - | openai-chat | - | sk-kimi-${mix(60)} | - | unsure | asks for baseUrl | from moonshot or moonshot-intl`] },
  { name: 'zhipu', text: `${hex(32)}.${mix(16)}`,
    found: [`key | other | - | openai-chat | - | ${hex(32)}.${mix(16)} | - | unsure | asks for baseUrl | from zhipu or zai`] },
  { name: 'uuid', text: `12345678-1234-1234-1234-1234567890ab`,
    found: [`key | other | - | openai-chat | - | 12345678-1234-1234-1234-1234567890ab | - | unsure | asks for baseUrl | from volcengine or byteplus`] },
  { name: 'masked', text: `sk-abcd...wxyz`,
    found: [`text | other | - | openai-chat | - | masked | - | unsure | asks for key and baseUrl`] },
  { name: 'placeholder', text: `OPENAI_API_KEY=YOUR_API_KEY`,
    found: [] },
  { name: 'oat', text: `CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-${mix(60)}`,
    found: [] },
  { name: 'sentence', text: `帮我配一下 deepseek，key 是 sk-${hex(32)}`,
    found: [`text | deepseek | DeepSeek | openai-chat | https://api.deepseek.com | sk-${hex(32)} | - | sure`] },
  { name: 'silicon', text: `硅基流动的key：sk-abcdefghijabcdefghijabcdefghijabcdefghijabcdefgh`,
    found: [`text | siliconflow | 硅基流动 · SiliconFlow | openai-chat | https://api.siliconflow.cn/v1 | sk-abcdefghijabcdefghijabcdefghijabcdefghijabcdefgh | - | sure`] },
  { name: 'page', text: `去 https://platform.deepseek.com/api_keys 拿的 sk-${hex(32)}`,
    found: [`text | deepseek | DeepSeek | openai-chat | https://api.deepseek.com | sk-${hex(32)} | - | sure`] },
  { name: 'full', text: `https://api.deepseek.com/chat/completions
sk-${hex(32)}`,
    found: [`code | deepseek | DeepSeek | openai-chat | https://api.deepseek.com | sk-${hex(32)} | - | sure`] },
  { name: 'orHost', text: `https://openrouter.ai
sk-or-v1-${hex(64)}`,
    found: [`text | openrouter | OpenRouter | openai-chat | https://openrouter.ai/api/v1 | sk-or-v1-${hex(64)} | - | sure`] },
  { name: 'noScheme', text: `api.example.com sk-${mix(48)}`,
    found: [`text | other | api.example.com | openai-chat | https://api.example.com/v1 | sk-${mix(48)} | - | unsure`] },
  { name: 'local', text: `http://localhost:11434`,
    found: [`text | ollama | Ollama | openai-chat | http://localhost:11434/v1 | - | - | sure`] },
  { name: 'lan', text: `192.168.1.5:3000 sk-${mix(48)}`,
    found: [`text | other | 192.168.1.5:3000 | openai-chat | http://192.168.1.5:3000/v1 | sk-${mix(48)} | - | unsure`] },
  { name: 'lm', text: `127.0.0.1:1234`,
    found: [`text | lmstudio | LM Studio | openai-chat | http://127.0.0.1:1234/v1 | - | - | sure`] },
  { name: 'two', text: `名称：甲 地址：https://a.example.com/v1 密钥：sk-${mix(48)}
名称：乙 地址：https://b.example.com/v1 密钥：sk-${hex(48)}`,
    found: [`text | other | 甲 | openai-chat | https://a.example.com/v1 | sk-${mix(48)} | - | unsure`,
      `text | other | 乙 | openai-chat | https://b.example.com/v1 | sk-${hex(48)} | - | unsure`] },
  { name: 'dotenv', text: `GITHUB_TOKEN=ghp_${mix(36)}
DATABASE_URL=postgres://u:p@h/db
DEEPSEEK_API_KEY=sk-${hex(32)}
MOONSHOT_API_KEY=sk-${mix(48)}
OPENROUTER_API_KEY=sk-or-v1-${hex(64)}
AWS_SECRET_ACCESS_KEY=${mix(40)}`,
    found: [`env | deepseek | DeepSeek | openai-chat | https://api.deepseek.com | sk-${hex(32)} | - | sure`,
      `env | moonshot | Kimi · 月之暗面 | openai-chat | https://api.moonshot.cn/v1 | sk-${mix(48)} | - | sure`,
      `env | openrouter | OpenRouter | openai-chat | https://openrouter.ai/api/v1 | sk-or-v1-${hex(64)} | - | sure`] },
  { name: 'docker', text: `docker run -d -e OPENAI_API_KEY=sk-${mix(48)} -e OPENAI_BASE_URL=https://api.example.com/v1 image`,
    found: [`env | other | api.example.com | openai-chat | https://api.example.com/v1 | sk-${mix(48)} | - | unsure`] },
  { name: 'compose', text: `services:
  app:
    environment:
      - OPENAI_API_KEY=sk-${mix(48)}
      - OPENAI_API_BASE_URL=https://api.example.com/v1
`,
    found: [`env | other | api.example.com | openai-chat | https://api.example.com/v1 | sk-${mix(48)} | - | unsure`] },
  { name: 'smart', text: `{“baseUrl”: “https://api.example.com/v1”, “apiKey”: “sk-${mix(48)}”}`,
    found: [`json | other | api.example.com | openai-chat | https://api.example.com/v1 | sk-${mix(48)} | - | unsure`] },
  { name: 'cut', text: `"baseUrl": "https://api.example.com/v1",
  "apiKey": "sk-${mix(48)}",
  "model": "example-chat"`,
    found: [`text | other | api.example.com | openai-chat | https://api.example.com/v1 | sk-${mix(48)} | example-chat | unsure`] },
  { name: 'lines', text: `API Key
sk-${mix(48)}
Base URL
https://api.example.com/v1
Model
example-chat`,
    found: [`text | other | api.example.com | openai-chat | https://api.example.com/v1 | sk-${mix(48)} | example-chat | unsure`] },
  { name: 'zero', text: `export ANTHROPIC_BASE_URL=https://api.example.com\u200b
export ANTHROPIC_AUTH_TOKEN=sk-${mix(48)}\u200b`,
    found: [`env | other | api.example.com | anthropic | https://api.example.com | sk-${mix(48)} | - | sure`] },
  { name: 'none', text: `你好，今天天气怎么样？`,
    found: [] },
  { name: 'nothing', text: ``,
    found: [] },
  { name: 'template', text: `cherrystudio://providers/api-keys?v=1&data={cherryConfig}`,
    found: [] },
  { name: 'mcp', text: `ccswitch://v1/import?resource=mcp&app=claude&config=e30%3D`,
    found: [] },
  { name: 'code', text: `client = OpenAI(api_key=os.environ["OPENAI_API_KEY"], base_url="https://api.example.com/v1")`,
    found: [`code | other | api.example.com | openai-chat | https://api.example.com/v1 | kept as OPENAI_API_KEY | - | unsure | asks for key`] },
  { name: 'address', text: `https://api.deepseek.com`,
    found: [`text | deepseek | DeepSeek | openai-chat | https://api.deepseek.com | - | - | sure | asks for key`] },
  { name: 'md', text: `**Base URL**: \`https://api.example.com/v1\`
**API Key**: \`sk-${mix(48)}\``,
    found: [`text | other | api.example.com | openai-chat | https://api.example.com/v1 | sk-${mix(48)} | - | unsure`] },
  { name: 'http', text: `POST /v1/chat/completions HTTP/1.1
Host: api.example.com
Authorization: Bearer sk-${mix(48)}`,
    found: [`text | other | api.example.com | openai-chat | https://api.example.com/v1 | sk-${mix(48)} | - | sure`] },
  { name: 'english', text: `Here you go: the base url is https://api.example.com/v1 and the api key is sk-${mix(48)}, use model example-chat`,
    found: [`text | other | api.example.com | openai-chat | https://api.example.com/v1 | sk-${mix(48)} | example-chat | unsure`] },
  { name: 'azure', text: `AZURE_OPENAI_ENDPOINT=https://my.openai.azure.com
AZURE_OPENAI_API_KEY=${hex(32)}`,
    found: [`env | other | my.openai.azure.com | openai-chat | https://my.openai.azure.com/v1 | ${hex(32)} | - | unsure`] },
  { name: 'qwen', text: `DASHSCOPE_API_KEY=sk-${hex(32)}`,
    found: [`env | qwen | Qwen · 阿里云百炼 | openai-chat | https://dashscope.aliyuncs.com/compatible-mode/v1 | sk-${hex(32)} | - | sure`] },
  { name: 'openaiHash', text: `OPENAI_API_KEY=sk-${hex(32)}`,
    found: [`env | other | - | openai-chat | - | sk-${hex(32)} | - | unsure | asks for baseUrl | from deepseek or qwen or qwen-intl`] },
  { name: 'openai', text: `OPENAI_API_KEY=sk-proj-${mix(100)}`,
    found: [`env | openai | OpenAI | openai-responses | https://api.openai.com/v1 | sk-proj-${mix(100)} | - | sure`] },
  { name: 'crs', text: `cr_${hex(64)}`,
    found: [`text | other | - | openai-chat | - | cr_${hex(64)} | - | unsure | asks for baseUrl`] },
  { name: 'own', text: `my-own-key-2026-abcdef`,
    found: [`key | other | - | openai-chat | - | my-own-key-2026-abcdef | - | unsure | asks for baseUrl`] },
  { name: 'commas', text: `sk-${mix(48)},sk-${hex(48)}`,
    found: [`text | other | - | openai-chat | - | sk-${mix(48)} | - | unsure | asks for baseUrl | from moonshot or openai or moonshot-intl`,
      `text | other | - | openai-chat | - | sk-${hex(48)} | - | unsure | asks for baseUrl | from moonshot or openai or moonshot-intl`] }
];
