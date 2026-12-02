import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { correlationId, observe } from '../common/observability/observability';
import { RabbitMQService } from '../messaging/rabbitmq.service';
import {
  ATTEMPT_HEADER,
  ORDER_CREATED_ROUTING_KEY,
  ORDERS_EXCHANGE,
  type OrderCreatedMessage,
} from '../messaging/topology';

type OutboxPayload = OrderCreatedMessage & { correlationId?: string };

@Injectable()
export class OrderEmailPublisher implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(OrderEmailPublisher.name);
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private stopping = false;

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly rabbit: RabbitMQService,
  ) {}

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => {
      this.running ??= this.drain()
        .catch((error: unknown) => this.logger.error('Could not read the order email outbox', error))
        .finally(() => { this.running = undefined; });
    }, 1000);
    this.timer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    clearInterval(this.timer);
    await this.running;
  }

  private async drain(): Promise<void> {
    for (let sent = 0; sent < 20 && !this.stopping; sent++) {
      const published = await this.dataSource.transaction(async (manager) => {
        // Hold only one outbox row across the bounded broker confirmation.
        // Other API replicas skip it and can work on other messages.
        const [job] = await manager.query<{ order_id: number; payload: OutboxPayload }[]>(
          `SELECT order_id, payload FROM order_email_outbox
           WHERE available_at <= now() ORDER BY available_at, order_id
           LIMIT 1 FOR UPDATE SKIP LOCKED`,
        );
        if (!job) return false;
        const { correlationId: storedId, ...payload } = job.payload;
        const id = correlationId(storedId);

        try {
          await this.rabbit.publishPersistent(
            ORDERS_EXCHANGE,
            ORDER_CREATED_ROUTING_KEY,
            payload,
            { [ATTEMPT_HEADER]: 0 },
            id,
          );
        } catch (error) {
          await manager.query(
            `UPDATE order_email_outbox SET available_at = statement_timestamp() + interval '5 seconds'
             WHERE order_id = $1`,
            [job.order_id],
          );
          observe('outbox.publish.deferred', {
            correlation_id: id,
            order_id: job.order_id,
          }, 'warn');
          this.logger.warn(`Order ${job.order_id} email remains in the outbox: ${String(error)}`);
          return false;
        }

        // The broker owns the persistent job now. A crash before this commit
        // can cause a repeat publish, so delivery is at least once.
        await manager.query('DELETE FROM order_email_outbox WHERE order_id = $1', [job.order_id]);
        observe('outbox.email.published', {
          correlation_id: id,
          order_id: job.order_id,
        });
        return true;
      });
      if (!published) return;
    }
  }
}
