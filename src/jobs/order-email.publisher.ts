import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';

import { RabbitMQService } from '../messaging/rabbitmq.service';
import {
  ATTEMPT_HEADER,
  ORDER_CREATED_ROUTING_KEY,
  ORDERS_EXCHANGE,
} from '../messaging/topology';
import {
  ORDER_CREATED_EVENT,
  type OrderCreatedEvent,
} from '../orders/events/order-events';

/**
 * Turns a domain event into a queued background job.
 *
 * This runs in the API process. It does the smallest possible amount of work -
 * hand the message to RabbitMQ and wait for the broker's confirmation - so the
 * customer's HTTP response is not held up by anything slow. The e-mail itself
 * is sent later, by the worker.
 */
@Injectable()
export class OrderEmailPublisher {
  private readonly logger = new Logger(OrderEmailPublisher.name);

  constructor(private readonly rabbit: RabbitMQService) {}

  @OnEvent(ORDER_CREATED_EVENT, { async: true })
  async handleOrderCreated(event: OrderCreatedEvent): Promise<void> {
    try {
      await this.rabbit.publishPersistent(
        ORDERS_EXCHANGE,
        ORDER_CREATED_ROUTING_KEY,
        event,
        { [ATTEMPT_HEADER]: 0 },
      );

      this.logger.log(
        `Queued confirmation e-mail for order ${event.orderNumber}`,
      );
    } catch (error) {
      // The order itself is already committed and the customer already has
      // their 201, so this must not throw. It is logged at error level because
      // it means one customer will not receive their confirmation.
      this.logger.error(
        `Could not queue the confirmation e-mail for order ${event.orderNumber}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }
}
