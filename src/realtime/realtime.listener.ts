import { Injectable } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';

import {
  ORDER_CREATED_EVENT,
  ORDER_STATUS_CHANGED_EVENT,
  type OrderCreatedEvent,
  type OrderStatusChangedEvent,
} from '../orders/events/order-events';
import { RealtimeGateway } from './realtime.gateway';

/**
 * Bridges domain events to the browser.
 *
 * Kept separate from the gateway so the gateway only deals with sockets and
 * authorisation, and separate from the orders module so orders never import a
 * transport. The same event that queues an e-mail also updates the dashboard;
 * neither listener knows the other exists.
 */
@Injectable()
export class RealtimeListener {
  constructor(private readonly gateway: RealtimeGateway) {}

  @OnEvent(ORDER_CREATED_EVENT)
  onOrderCreated(event: OrderCreatedEvent): void {
    this.gateway.emitOrderCreated({
      orderId: event.orderId,
      orderNumber: event.orderNumber,
      userId: event.userId,
      customerName: event.customerName,
      totalAmount: event.totalAmount,
      currency: event.currency,
      itemCount: event.items.length,
      status: 'PENDING',
      placedAt: event.placedAt,
    });
  }

  @OnEvent(ORDER_STATUS_CHANGED_EVENT)
  onOrderStatusChanged(event: OrderStatusChangedEvent): void {
    this.gateway.emitOrderStatusChanged(event.userId, {
      orderId: event.orderId,
      orderNumber: event.orderNumber,
      previousStatus: event.previousStatus,
      status: event.status,
      changedAt: event.changedAt,
    });
  }
}
