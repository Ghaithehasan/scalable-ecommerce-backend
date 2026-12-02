import 'reflect-metadata';

import { Logger, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';

import { observe, observabilityLogger } from './common/observability/observability';
import { OrderEmailConsumer } from './jobs/order-email.consumer';
import { MailModule } from './mail/mail.module';
import { RabbitMQModule } from './messaging/rabbitmq.module';

/**
 * The worker process.
 *
 * A second entrypoint rather than a thread inside the API, for three reasons:
 *
 *   it can be stopped and started on its own, which is exactly what the
 *   requirement asks to be demonstrated;
 *
 *   it can be scaled on its own - run three workers and RabbitMQ shares the
 *   queue between them, with no change to the API;
 *
 *   a slow or wedged mail server cannot consume the web server's event loop.
 *
 * It loads only what it needs: configuration, the broker and the mailer. No
 * HTTP server, no database, no WebSocket gateway.
 */
@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, cache: true }),
    RabbitMQModule,
    MailModule,
  ],
  providers: [OrderEmailConsumer],
})
class WorkerModule {}

async function bootstrap(): Promise<void> {
  const logger = new Logger('Worker');

  // createApplicationContext, not create(): there is nothing to listen on.
  const app = await NestFactory.createApplicationContext(WorkerModule, {
    logger: observabilityLogger('worker') ?? ['error', 'warn', 'log'],
  });

  // Without this, SIGTERM would kill the process outright and a message being
  // handled at that moment would never be acked. With it, the consumer is
  // cancelled and the channel closed, so RabbitMQ requeues the message for
  // the next worker instead of losing it.
  app.enableShutdownHooks();

  logger.log('Order e-mail worker started. Waiting for jobs...');
}

void bootstrap().catch((error: unknown) => {
  if (process.env.OBSERVABILITY_ENABLED === 'true') {
    observe('worker.startup.failed', {}, 'error');
  } else {
    console.error('Worker failed to start:', error);
  }
  process.exit(1);
});
