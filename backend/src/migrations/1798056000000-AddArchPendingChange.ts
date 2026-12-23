import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddArchPendingChange1798056000000 implements MigrationInterface {
  name = 'AddArchPendingChange1798056000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "arch_pending_change" (
        "archPkgId" integer NOT NULL,
        "repoId" integer NOT NULL,
        "previousVersion" character varying,
        CONSTRAINT "PK_arch_pending_change" PRIMARY KEY ("archPkgId", "repoId"),
        CONSTRAINT "FK_arch_pending_change_archPkg" FOREIGN KEY ("archPkgId") REFERENCES "archlinux_package"("id") ON DELETE CASCADE,
        CONSTRAINT "FK_arch_pending_change_repo" FOREIGN KEY ("repoId") REFERENCES "repo"("id") ON DELETE CASCADE
      )`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_arch_pending_change_repoId" ON "arch_pending_change" ("repoId")`);
    await queryRunner.query(
      `INSERT INTO "arch_pending_change" ("archPkgId", "repoId", "previousVersion")
       SELECT pkg."id", repo."id", pkg."previousVersion"
       FROM "archlinux_package" pkg CROSS JOIN "repo" repo
       WHERE pkg."triggersPending" AND repo."isActive" AND repo."dbPath" IS NOT NULL`,
    );
    await queryRunner.query(`DROP INDEX "IDX_archlinux_package_triggersPending"`);
    await queryRunner.query(`ALTER TABLE "archlinux_package" DROP COLUMN "triggersPending"`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "archlinux_package" ADD "triggersPending" boolean NOT NULL DEFAULT false`);
    await queryRunner.query(
      `CREATE INDEX "IDX_archlinux_package_triggersPending" ON "archlinux_package" ("triggersPending") WHERE "triggersPending"`,
    );
    await queryRunner.query(
      `UPDATE "archlinux_package" SET "triggersPending" = true WHERE "id" IN (SELECT "archPkgId" FROM "arch_pending_change")`,
    );
    await queryRunner.query(`DROP TABLE "arch_pending_change"`);
  }
}
