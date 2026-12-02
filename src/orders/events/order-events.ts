import type { OrderCreatedMessage } from '../../messaging/topology';

/**
 * Domain events the orders module announces.
 *
 * The orders module knows nothing about RabbitMQ, e-mail or WebSockets. It
 * states what happened; listeners decide what that means. Adding a third
 * consequence later (an SMS, an audit log) touches no order code at all.
 */
export const ORDER_CREATED_EVENT = 'order.created';
export const ORDER_STATUS_CHANGED_EVENT = 'order.status.changed';

export type OrderCreatedEvent = OrderCreatedMessage;

export interface OrderStatusChangedEvent {
  orderId: number;
  orderNumber: string;
  /** Who owns the order: only this user may be told on their private channel. */
  userId: number;
  previousStatus: string;
  status: string;
  changedAt: string;
}
