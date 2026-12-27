import { z } from 'zod';

export const llmReplySchema = z.object({
  findings: z.array(
    z.object({
      severity: z.enum(['critical', 'warning', 'info']),
      file: z.string(),
      match: z.string(),
      reason: z.string(),
    }),
  ),
  falsePositives: z.array(z.object({ id: z.number(), reason: z.string() })),
});
export type LlmReply = z.infer<typeof llmReplySchema>;
export type LlmFinding = LlmReply['findings'][number];
