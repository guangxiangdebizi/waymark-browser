import { z } from 'zod';
import { TraceExporter } from '../../ecosystem/TraceExporter.js';
import type { ToolContext } from './context.js';

export function registerTracesTools({ server, runtime, wrap, tasks }: ToolContext) {
  const exporter = new TraceExporter(runtime.audit, key => tasks?.get(key)?.name);
  server.registerTool('traces', {
    description: 'Summarize or export redacted SFT / DPO training trajectories from Waymark audit logs and snapshot artifacts (#7).',
    inputSchema: {
      action: z.enum(['summary', 'export']).default('summary'),
      format: z.enum(['sft', 'dpo']).optional(),
      days: z.number().int().min(1).max(3650).optional(),
      session: z.string().min(1).max(200).optional(),
      onlySuccess: z.boolean().optional(),
      redact: z.boolean().optional(),
      outputPath: z.string().min(1).max(400).optional()
    }
  }, wrap('traces', async args => {
    if (args.action === 'summary') return await exporter.summary(args.days);
    return await exporter.export({
      format: args.format, days: args.days, session: args.session,
      onlySuccess: args.onlySuccess, redact: args.redact, outputPath: args.outputPath
    });
  }));
}
