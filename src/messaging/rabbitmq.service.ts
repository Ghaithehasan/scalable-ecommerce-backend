import {
  Injectable,
  Logger,
  OnApplicationShutdown,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as amqp from 'amqplib';

import {
  ORDER_EMAIL_DLQ,
  ORDER_EMAIL_QUEUE,
  ORDER_EMAIL_RETRY_QUEUE,
  ORDERS_EXCHANGE,
  ORDERS_RETRY_EXCHANGE,
  RETRY_DELAY_MS,
} from './topology';

/**
 * Owns the connection to RabbitMQ and declares the topology.
 *
 * Both entrypoints use it: the API (which publishes) and the worker (which
 * consumes). Declaring the topology on both sides is deliberate - whichever
 * starts first creates it, and `assert*` is idempotent, so neither has to wait
 * for the other.
 */
@Injectable()
export class RabbitMQService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(RabbitMQService.name);
  private connection?: amqp.ChannelModel;

  /**
   * A *confirm* channel, not a plain one. On a plain channel `publish` only
   * writes to a socket buffer and returns true, so a broker that dies a
   * millisecond later takes the job with it and the API never knows. A confirm
   * channel makes the broker acknowledge every message, which is what
   * `publishPersistent` below waits for.
   */
  private publishChannel?: amqp.ConfirmChannel;

  constructor(private readonly config: ConfigService) {}

  async onModuleInit(): Promise<void> {
    await this.connect();
  }

  async onApplicationShutdown(): Promise<void> {
    try {
      await this.publishChannel?.close();
      await this.connection?.close();
    } catch {
      // Shutting down; a failure to close cleanly changes nothing.
    }
  }

  private url(): string {
    const url =
      this.config.get<string>('RABBITMQ_URL') ??
      'amqp://guest:guest@127.0.0.1:5672';

    // amqplib takes the heartbeat from the URL, not from socket options. A
    // heartbeat is what lets both sides notice a dead peer quickly instead of
    // waiting for a TCP timeout that can take minutes.
    return url.includes('heartbeat=') ? url : `${url}?heartbeat=15`;
  }

  private async connect(): Promise<void> {
    const url = this.url();
    this.connection = await amqp.connect(url);

    this.connection.on('error', (error: Error) => {
      this.logger.error(`RabbitMQ connection error: ${error.message}`);
    });
    this.connection.on('close', () => {
      this.logger.warn('RabbitMQ connection closed');
    });

    this.publishChannel = await this.connection.createConfirmChannel();
    await this.assertTopology(this.publishChannel);

    this.logger.log(`Connected to RabbitMQ at ${redact(url)}`);
  }

  /**
   * Declares every exchange and queue. Safe to call repeatedly: RabbitMQ's
   * assert operations only fail if an object already exists with different
   * settings, which is exactly the mismatch we want to hear about loudly.
   */
  async assertTopology(channel: amqp.Channel): Promise<void> {
    await channel.assertExchange(ORDERS_EXCHANGE, 'direct', { durable: true });
    await channel.assertExchange(ORDERS_RETRY_EXCHANGE, 'direct', {
      durable: true,
    });

    // The dead letter queue. Nothing consumes it; a human looks at it.
    await channel.assertQueue(ORDER_EMAIL_DLQ, { durable: true });

    // The work queue.
    await channel.assertQueue(ORDER_EMAIL_QUEUE, { durable: true });
    await channel.bindQueue(ORDER_EMAIL_QUEUE, ORDERS_EXCHANGE, 'order.created');
    await channel.bindQueue(
      ORDER_EMAIL_QUEUE,
      ORDERS_RETRY_EXCHANGE,
      'order.created',
    );

    // The retry queue holds a failed job for a while and then lets it die
    // INTO the retry exchange, which is bound back to the work queue. This is
    // the standard way to get a delayed redelivery out of RabbitMQ without a
    // plugin: nothing consumes this queue, the TTL does the work.
    await channel.assertQueue(ORDER_EMAIL_RETRY_QUEUE, {
      durable: true,
      messageTtl: RETRY_DELAY_MS,
      deadLetterExchange: ORDERS_RETRY_EXCHANGE,
      deadLetterRoutingKey: 'order.created',
    });
  }

  /**
   * Publishes a message and resolves only once the broker has confirmed it.
   *
   * `persistent: true` writes the message to disk, so a broker restart does
   * not lose it. Together with the durable queue above, that is the whole of
   * requirement "do not lose messages if the queue is restarted".
   */
  async publishPersistent(
    exchange: string,
    routingKey: string,
    payload: unknown,
    headers: Record<string, unknown> = {},
  ): Promise<void> {
    const channel = this.publishChannel;

    if (!channel) {
      throw new Error('RabbitMQ publish channel is not available');
    }

    const body = Buffer.from(JSON.stringify(payload));

    await new Promise<void>((resolve, reject) => {
      channel.publish(
        exchange,
        routingKey,
        body,
        {
          persistent: true,
          contentType: 'application/json',
          timestamp: Date.now(),
          headers,
        },
        (error) => (error ? reject(error) : resolve()),
      );
    });
  }

  /** A dedicated channel for a consumer, with its own prefetch. */
  async createConsumerChannel(prefetch: number): Promise<amqp.Channel> {
    if (!this.connection) {
      throw new Error('RabbitMQ connection is not available');
    }

    const channel = await this.connection.createChannel();
    await this.assertTopology(channel);

    // One unacknowledged message at a time. Without this the broker would push
    // the whole queue at the worker, and stopping it mid-flight would mean
    // many messages redelivered at once.
    await channel.prefetch(prefetch);

    return channel;
  }

  /** True when the broker is reachable; used by the health endpoint. */
  isConnected(): boolean {
    return Boolean(this.connection && this.publishChannel);
  }
}

/** Keeps the password out of the logs. */
function redact(url: string): string {
  return url.replace(/\/\/([^:]+):([^@]+)@/, '//$1:***@');
}
