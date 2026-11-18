import { Global, Module } from '@nestjs/common';

import { RabbitMQService } from './rabbitmq.service';

/**
 * Global because both entrypoints need the same connection: the API publishes
 * jobs, the worker consumes them, and in development both run from the same
 * codebase.
 */
@Global()
@Module({
  providers: [RabbitMQService],
  exports: [RabbitMQService],
})
export class RabbitMQModule {}
