import { Module } from '@nestjs/common';

import { OrderEmailPublisher } from './order-email.publisher';

/**
 * The API side of background work: it only publishes jobs.
 *
 * The consumer deliberately lives in WorkerModule instead, so that the API
 * process never sends e-mail even by accident.
 */
@Module({
  providers: [OrderEmailPublisher],
})
export class JobsModule {}
