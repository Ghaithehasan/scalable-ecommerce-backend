import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AddOrderEmailOutbox1795046400000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE order_email_outbox (
      order_id integer PRIMARY KEY,
      payload jsonb NOT NULL,
      available_at timestamptz NOT NULL DEFAULT now()
    )`);
    await queryRunner.query(`CREATE INDEX idx_order_email_outbox_available
      ON order_email_outbox (available_at, order_id)`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('LOCK TABLE order_email_outbox IN ACCESS EXCLUSIVE MODE');
    const [row] = await queryRunner.query(
      'SELECT EXISTS (SELECT 1 FROM order_email_outbox) AS pending',
    );
    if (row.pending) {
      throw new Error('Publish pending order emails before reverting the outbox');
    }
    await queryRunner.query('DROP TABLE order_email_outbox');
  }
}
