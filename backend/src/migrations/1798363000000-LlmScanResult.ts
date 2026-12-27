import { MigrationInterface, QueryRunner } from 'typeorm';

export class LlmScanResult1798363000000 implements MigrationInterface {
  name = 'LlmScanResult1798363000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "llm_scan_result" (
        "cacheKey" character varying NOT NULL,
        "reply" jsonb NOT NULL,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_llm_scan_result" PRIMARY KEY ("cacheKey")
      )`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "llm_scan_result"`);
  }
}
