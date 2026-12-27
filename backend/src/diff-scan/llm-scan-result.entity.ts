import { Column, CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';
import { type LlmReply } from './llm-reply';

@Entity('llm_scan_result')
export class LlmScanResult {
  @PrimaryColumn({ type: 'varchar' })
  cacheKey!: string;

  @Column({ type: 'jsonb' })
  reply!: LlmReply;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;
}
