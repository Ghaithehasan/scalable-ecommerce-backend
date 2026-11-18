/**
 * The RabbitMQ topology for background jobs.
 *
 * Everything about losing-no-messages is decided here, so it is worth reading
 * this file before the code that uses it.
 *
 *                      publish (persistent, confirmed)
 *                                   │
 *                                   ▼
 *                      ┌────────────────────────┐
 *                      │  orders.events         │  durable direct exchange
 *                      └───────────┬────────────┘
 *                                  │ routing key: order.created
 *                                  ▼
 *                      ┌────────────────────────┐
 *                      │  orders.email          │  durable queue
 *                      │  (the work queue)      │
 *                      └───────────┬────────────┘
 *                                  │ worker: prefetch 1, manual ack
 *                      ┌───────────┴────────────┐
 *                   ok │                        │ failed
 *                      ▼                        ▼
 *                    ack                 attempts < MAX ?
 *                                         │            │
 *                                    yes  │            │ no
 *                                         ▼            ▼
 *                      ┌────────────────────────┐   ┌──────────────────────┐
 *                      │ orders.email.retry     │   │ orders.email.dlq     │
 *                      │ TTL 10s, then expires  │   │ parked for a human   │
 *                      │ back to orders.events  │   └──────────────────────┘
 *                      └────────────────────────┘
 *
 * The four guarantees, and what provides each one:
 *
 *   1. The broker restarts          durable exchange + durable queue +
 *                                   persistent messages (deliveryMode 2)
 *   2. The publish never arrives    publisher confirms: the API does not
 *                                   consider a job queued until the broker
 *                                   has written it
 *   3. The worker stops or crashes  manual ack. An unacked message is
 *                                   requeued by the broker the moment the
 *                                   connection drops, so a half-done job is
 *                                   never lost
 *   4. The job always fails         bounded retries with a delay, then the
 *                                   dead letter queue, so one poisoned
 *                                   message cannot block the rest
 */

/** Durable direct exchange every order event is published to. */
export const ORDERS_EXCHANGE = 'orders.events';

/**
 * Where messages land after their retry delay. Declared separately from
 * ORDERS_EXCHANGE so a retried message re-enters the work queue by the same
 * route as a fresh one.
 */
export const ORDERS_RETRY_EXCHANGE = 'orders.events.retry';

/** Routing key for "a customer placed an order". */
export const ORDER_CREATED_ROUTING_KEY = 'order.created';

/** The work queue the e-mail worker consumes. */
export const ORDER_EMAIL_QUEUE = 'orders.email';

/** Holds a failed job for RETRY_DELAY_MS, then returns it to the work queue. */
export const ORDER_EMAIL_RETRY_QUEUE = 'orders.email.retry';

/** Final resting place for a job that failed MAX_ATTEMPTS times. */
export const ORDER_EMAIL_DLQ = 'orders.email.dlq';

/**
 * How many times a single job is attempted before it is parked in the DLQ.
 * Counted in a custom header, not RabbitMQ's x-death, because x-death counts
 * dead-letterings rather than business attempts and is easy to misread.
 */
export const MAX_ATTEMPTS = 5;

/** Delay before a failed job is retried. */
export const RETRY_DELAY_MS = 10_000;

/** Header carrying the attempt counter across retries. */
export const ATTEMPT_HEADER = 'x-attempt';

export interface OrderCreatedMessage {
  orderId: number;
  orderNumber: string;
  userId: number;
  customerEmail: string;
  customerName: string;
  totalAmount: number;
  currency: string;
  items: {
    productId: number;
    productName: string;
    quantity: number;
    unitPrice: number;
  }[];
  placedAt: string;
}
