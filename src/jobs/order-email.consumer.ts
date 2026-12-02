import {
  Injectable,
  Logger,
  OnApplicationShutdown,
  OnModuleInit,
} from '@nestjs/common';
import type { Channel, ConsumeMessage } from 'amqplib';

import {
  correlationId,
  observabilityEnabled,
  observe,
  withCorrelation,
} from '../common/observability/observability';
import { MailService } from '../mail/mail.service';
import { renderOrderConfirmation } from '../mail/order-confirmation.template';
import { RabbitMQService } from '../messaging/rabbitmq.service';
import {
  ATTEMPT_HEADER,
  MAX_ATTEMPTS,
  ORDER_EMAIL_DLQ,
  ORDER_EMAIL_QUEUE,
  ORDER_EMAIL_RETRY_QUEUE,
  type OrderCreatedMessage,
} from '../messaging/topology';

/**
 * The worker: reads jobs from the queue and sends the e-mail.
 *
 * This is where "no message is lost" is actually earned, and the order of
 * operations is the whole point:
 *
 *     send the e-mail  ──▶  THEN ack
 *
 * never the other way round. An ack tells RabbitMQ it may forget the message.
 * Acking first and sending second would mean a worker that dies mid-send
 * destroys the job. Acking last means the broker still holds it: when the
 * connection drops, the message becomes available again and another worker -
 * or the same one after a restart - picks it up.
 */
@Injectable()
export class OrderEmailConsumer implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(OrderEmailConsumer.name);
  private channel?: Channel;
  private consumerTag?: string;

  constructor(
    private readonly rabbit: RabbitMQService,
    private readonly mail: MailService,
  ) {}

  async onModuleInit(): Promise<void> {
    // prefetch 1: take one job at a time. The worker is I/O bound on an SMTP
    // round trip, and holding a single unacked message keeps the redelivery
    // set small if it dies.
    this.channel = await this.rabbit.createConsumerChannel(1);

    const { consumerTag } = await this.channel.consume(
      ORDER_EMAIL_QUEUE,
      (message) => {
        if (message) {
          const id = correlationId(message.properties.correlationId);
          if (id) void withCorrelation(id, () => this.handle(message));
          else void this.handle(message);
        }
      },
      // Manual acknowledgement. The default (noAck: true) would have the
      // broker drop the message the instant it is delivered.
      { noAck: false },
    );

    this.consumerTag = consumerTag;
    this.logger.log(`Worker consuming ${ORDER_EMAIL_QUEUE} (prefetch 1)`);
  }

  async onApplicationShutdown(): Promise<void> {
    try {
      // Stop taking new work, then close. Anything still unacked goes back to
      // the queue, which is exactly what should happen.
      if (this.channel && this.consumerTag) {
        await this.channel.cancel(this.consumerTag);
      }
      await this.channel?.close();
    } catch {
      // Shutting down anyway.
    }
  }

  private async handle(message: ConsumeMessage): Promise<void> {
    const channel = this.channel;
    if (!channel) return;

    const attempt = readAttempt(message);
    let job: OrderCreatedMessage;

    try {
      job = JSON.parse(message.content.toString()) as OrderCreatedMessage;
    } catch {
      // Unparseable content can never succeed, so retrying is pointless: it
      // goes straight to the dead letter queue.
      this.logger.error('Discarding a message that is not valid JSON');
      observe('worker.email.invalid_json', {}, 'error');
      channel.sendToQueue(ORDER_EMAIL_DLQ, message.content, {
        persistent: true,
        correlationId: message.properties.correlationId,
        headers: { ...message.properties.headers, 'x-error': 'invalid-json' },
      });
      channel.ack(message);
      return;
    }

    try {
      const { subject, text, html } = renderOrderConfirmation(job);

      const messageId = await this.mail.send({
        to: job.customerEmail,
        subject,
        text,
        html,
      });

      // Only now is it safe to forget the job.
      channel.ack(message);

      if (observabilityEnabled) {
        observe('worker.email.sent', { order_id: job.orderId, attempt: attempt + 1 });
      } else {
        this.logger.log(
          `Sent confirmation for order ${job.orderNumber} to ${job.customerEmail} ` +
            `(attempt ${attempt + 1}, messageId ${messageId})`,
        );
      }
    } catch (error) {
      await this.scheduleRetryOrPark(channel, message, job, attempt, error);
    }
  }

  /**
   * A send failed. Either give it another chance after a delay, or park it.
   *
   * The failed message is republished rather than `nack`ed back onto the same
   * queue: a plain requeue would redeliver it immediately and spin at full
   * speed against a mail server that is probably still down. Going through the
   * retry queue adds the TTL delay and carries the attempt counter forward.
   */
  private async scheduleRetryOrPark(
    channel: Channel,
    message: ConsumeMessage,
    job: OrderCreatedMessage,
    attempt: number,
    error: unknown,
  ): Promise<void> {
    const reason = observabilityEnabled
      ? 'mail-delivery-failed'
      : error instanceof Error ? error.message : String(error);
    const nextAttempt = attempt + 1;

    if (nextAttempt >= MAX_ATTEMPTS) {
      observe('worker.email.dead_lettered', { order_id: job.orderId, attempt: nextAttempt }, 'error');
      this.logger.error(
        `Order ${job.orderNumber}: giving up after ${nextAttempt} attempts; ` +
          `moving to ${ORDER_EMAIL_DLQ}. Last error: ${reason}`,
      );

      channel.sendToQueue(ORDER_EMAIL_DLQ, message.content, {
        persistent: true,
        correlationId: message.properties.correlationId,
        headers: {
          ...message.properties.headers,
          [ATTEMPT_HEADER]: nextAttempt,
          'x-last-error': reason,
          'x-failed-at': new Date().toISOString(),
        },
      });
      channel.ack(message);
      return;
    }

    observe('worker.email.retry_scheduled', { order_id: job.orderId, attempt: nextAttempt }, 'warn');
    this.logger.warn(
      `Order ${job.orderNumber}: attempt ${nextAttempt} failed (${reason}); ` +
        `retrying shortly`,
    );

    channel.sendToQueue(ORDER_EMAIL_RETRY_QUEUE, message.content, {
      persistent: true,
      correlationId: message.properties.correlationId,
      headers: {
        ...message.properties.headers,
        [ATTEMPT_HEADER]: nextAttempt,
        'x-last-error': reason,
      },
    });
    channel.ack(message);
  }
}

/** Reads the attempt counter, defaulting to 0 for a first delivery. */
function readAttempt(message: ConsumeMessage): number {
  const raw = message.properties.headers?.[ATTEMPT_HEADER];
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : 0;
}
