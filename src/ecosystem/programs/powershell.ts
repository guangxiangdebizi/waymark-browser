import { execFile } from 'node:child_process';
import type { Wanted } from './draft.js';
import { interpreterFor, readerFor } from './interpreter.js';

/** PowerShell reads its own scripts: its parser makes a tree of them and starts nothing. The answer is Base64, which no code page changes. */
const READER = `
$reader = New-Object IO.StreamReader([Console]::OpenStandardInput(), [Text.Encoding]::UTF8); $text = $reader.ReadToEnd()
$tokens = $null; $errors = $null
$tree = [System.Management.Automation.Language.Parser]::ParseInput($text, [ref]$tokens, [ref]$errors)
$help = $tree.GetHelpContent(); $asks = @($tree.FindAll({ $args[0] -is [System.Management.Automation.Language.CommandAst] -and $args[0].GetCommandName() -in 'Read-Host','Get-Credential','pause' }, $true)).Count
$inputs = @(if ($tree.ParamBlock) { $tree.ParamBlock.Parameters | ForEach-Object {
  $name = $_.Name.VariablePath.UserPath; $usual = $null; $required = $false; $choices = $null; $said = $null
  if ($_.DefaultValue) { try { $usual = $_.DefaultValue.SafeGetValue() } catch {} }
  foreach ($note in $_.Attributes) {
    if ($note.TypeName.Name -eq 'Parameter') { foreach ($word in $note.NamedArguments) { if ($word.ArgumentName -eq 'Mandatory') { $required = $word.ExpressionOmitted -or "$($word.Argument)" -match 'true' }; if ($word.ArgumentName -eq 'HelpMessage') { try { $said = $word.Argument.SafeGetValue() } catch {} } } }
    if ($note.TypeName.Name -eq 'ValidateSet') { $choices = @($note.PositionalArguments | ForEach-Object { try { "$($_.SafeGetValue())" } catch {} }) }
  }
  if (-not $said -and $help -and $help.Parameters) { $said = $help.Parameters[$name.ToUpper()] }
  @{ name = $name; kind = $_.StaticType.FullName; default = $usual; required = $required; choices = $choices; help = $said }
} })
$wrong = if ($errors.Count) { @{ line = $errors[0].Extent.StartLineNumber; message = $errors[0].Message } } else { $null }
$about = if ($help) { if ($help.Synopsis) { $help.Synopsis } else { $help.Description } } else { $null }
[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((@{ inputs = $inputs; about = $about; asks = $asks; wrong = $wrong } | ConvertTo-Json -Depth 5 -Compress)))
`;
export interface PowerShellSays { about?: string | null; inputs: Wanted[]; asks: number; wrong?: { line: number; message: string } | null }
interface Parameter { name: string; kind: string; default?: unknown; required?: boolean; choices?: string[] | null; help?: string | null }

function wantedOf({ name, kind, default: usual, required, choices, help }: Parameter): Wanted {
  const list = kind.endsWith('[]'), plain = kind.replace('[]', '');
  const type = /Switch|Boolean/.test(plain) ? 'boolean' : /Int|Byte/.test(plain) ? 'integer' : /Double|Decimal|Single/.test(plain) ? 'number' : 'string';
  return { name, type, flag: `-${name}`, help, required, choices, ...(list ? { list } : {}), ...(/Secure|Credential/.test(plain) ? { format: 'secret' as const } : {}), ...(usual === null || usual === undefined || typeof usual === 'object' && !Array.isArray(usual) ? {} : { default: usual as Wanted['default'] }) };
}

export async function powershellSays(text: Buffer, script: string, trusted: boolean, chosen?: string): Promise<PowerShellSays | undefined> {
  const program = readerFor('powershell', interpreterFor('powershell', script, chosen).program, trusted);
  return program === undefined ? undefined : await new Promise(resolve => {
    const child = execFile(program, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(READER, 'utf16le').toString('base64')], { encoding: 'latin1', timeout: 30_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      try {
        const said = JSON.parse(Buffer.from(stdout.trim().split(/\s+/).at(-1) ?? '', 'base64').toString('utf8')) as { about?: string | null; asks: number; wrong?: PowerShellSays['wrong']; inputs: Parameter[] | Parameter };
        resolve(error ? undefined : { ...said, inputs: [said.inputs ?? []].flat().map(wantedOf) });
      } catch { resolve(undefined); }
    });
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(text);
  });
}
