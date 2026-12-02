import { EventEmitter2 } from '@nestjs/event-emitter';
import { getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import request from 'supertest';

import { OrderEntity } from '../src/orders/entities/order.entity';
import { OrderItemEntity } from '../src/orders/entities/order-item.entity';
import { OrderStatus } from '../src/orders/enums/order-status.enum';
import { OrdersController } from '../src/orders/orders.controller';
import { OrdersService } from '../src/orders/orders.service';
import { ProductEntity } from '../src/products/entities/product.entity';
import { ProductsService } from '../src/products/products.service';
import { InventoryClient } from '../src/inventory/inventory.client';
import { InventoryOperationsService } from '../src/inventory/inventory-operations.service';
import {
  createHarness,
  CUSTOMER,
  Harness,
  OTHER_CUSTOMER,
  RESPONSIBLE,
} from './test-harness';

interface FindArgs {
  where?: { id?: number; userId?: number; status?: OrderStatus };
  skip?: number;
  take?: number;
  order?: Record<string, string>;
  relations?: { items: { product: boolean } };
}

function makeProduct(
  id: number,
  price: number,
  isActive = true,
): ProductEntity {
  return Object.assign(new ProductEntity(), {
    id,
    name: `Product ${id}`,
    description: null,
    price,
    categoryId: 1,
    isActive,
    images: [],
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
  });
}

function makeOrder(
  id: number,
  userId: number,
  status: OrderStatus = OrderStatus.PENDING,
): OrderEntity {
  return Object.assign(new OrderEntity(), {
    id,
    orderNumber: `ORD-20260101-00000${id}`,
    userId,
    status,
    totalAmount: 250,
    items: [
      Object.assign(new OrderItemEntity(), {
        id: id * 10,
        orderId: id,
        productId: 1,
        product: makeProduct(1, 125),
        quantity: 2,
        unitPrice: 125,
        createdAt: new Date('2026-01-01T00:00:00Z'),
        updatedAt: new Date('2026-01-01T00:00:00Z'),
      }),
    ],
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
  });
}

describe('Orders HTTP API (mocked repositories)', () => {
  let harness: Harness;
  let orderRepository: Record<string, jest.Mock>;
  let orders: OrderEntity[];
  let transactionQuery: jest.Mock;

  // Order 1 belongs to CUSTOMER (id 10), order 2 to OTHER_CUSTOMER (id 11).
  beforeEach(async () => {
    orders = [makeOrder(1, CUSTOMER.id), makeOrder(2, OTHER_CUSTOMER.id)];

    const catalogue = [
      makeProduct(1, 125),
      makeProduct(2, 19.99),
      makeProduct(3, 50, false),
    ];

    const matchingOrders = (where: FindArgs['where'] = {}) =>
      orders.filter(
        (order) =>
          (where.id === undefined || order.id === where.id) &&
          (where.userId === undefined || order.userId === where.userId) &&
          (where.status === undefined || order.status === where.status),
      );

    orderRepository = {
      find: jest.fn().mockImplementation(async (args: FindArgs) => {
        const skip = args.skip ?? 0;
        return matchingOrders(args.where)
          .sort(
            (a, b) =>
              b.createdAt.getTime() - a.createdAt.getTime() || b.id - a.id,
          )
          .slice(skip, args.take === undefined ? undefined : skip + args.take);
      }),
      count: jest
        .fn()
        .mockImplementation(
          async (args: Pick<FindArgs, 'where'>) =>
            matchingOrders(args.where).length,
        ),
      findOne: jest
        .fn()
        .mockImplementation(
          async (args: { where: { id: number } }) =>
            orders.find((order) => order.id === args.where.id) ?? null,
        ),
      create: jest
        .fn()
        .mockImplementation((data: Partial<OrderEntity>) =>
          Object.assign(new OrderEntity(), data),
        ),
      save: jest.fn().mockImplementation(async (order: OrderEntity) => {
        const saved = Object.assign(order, { id: order.id ?? 3 });
        if (!orders.some((existing) => existing.id === saved.id)) {
          orders.push(
            Object.assign(saved, {
              createdAt: new Date('2026-02-01T00:00:00Z'),
              updatedAt: new Date('2026-02-01T00:00:00Z'),
            }),
          );
        }
        return saved;
      }),
      update: jest
        .fn()
        .mockImplementation(
          async (
            where: { id: number; status: OrderStatus },
            patch: Partial<OrderEntity>,
          ) => {
            const order = orders.find(
              (item) => item.id === where.id && item.status === where.status,
            );
            if (!order) return { affected: 0 };
            Object.assign(order, patch);
            return { affected: 1 };
          },
        ),
      remove: jest.fn().mockImplementation(async (order: OrderEntity) => {
        orders = orders.filter((existing) => existing.id !== order.id);
        return order;
      }),
    };

    const orderItemRepository = {
      create: jest
        .fn()
        .mockImplementation((data: Partial<OrderItemEntity>) =>
          Object.assign(new OrderItemEntity(), data),
        ),
    };

    transactionQuery = jest.fn().mockImplementation(async (sql: string) =>
      sql.includes('SELECT * FROM inventory_order_operations') ? [{ status: 'PENDING' }] : [[], 1],
    );
    const dataSource = {
      transaction: jest
        .fn()
        .mockImplementation(
          async (runInTransaction: (manager: unknown) => Promise<unknown>) =>
            runInTransaction({
              query: transactionQuery,
              getRepository: (entity: unknown) =>
                entity === OrderItemEntity
                  ? orderItemRepository
                  : orderRepository,
            }),
        ),
    };

    // The real ProductsService supplies the prices, so the price snapshot is
    // exercised through the module boundary rather than around it.
    const productsService = {
      findByIds: jest
        .fn()
        .mockImplementation(async (ids: number[]) =>
          catalogue.filter((product) => ids.includes(product.id)),
        ),
    };

    harness = await createHarness({
      controllers: [OrdersController],
      providers: [
        OrdersService,
        // A real emitter with no subscribers: the order flow announces its
        // domain events exactly as in production, and nothing listens here.
        { provide: EventEmitter2, useValue: new EventEmitter2() },
        { provide: getRepositoryToken(OrderEntity), useValue: orderRepository },
        { provide: getDataSourceToken(), useValue: dataSource },
        { provide: ProductsService, useValue: productsService },
        {
          provide: InventoryClient,
          useValue: {
            reserveStock: jest.fn().mockResolvedValue({}),
            releaseStock: jest.fn().mockResolvedValue({}),
          },
        },
        {
          provide: InventoryOperationsService,
          useValue: {
            operationKey: jest.fn().mockReturnValue('test-key'),
            fingerprint: jest.fn().mockReturnValue('test-hash'),
            find: jest.fn().mockResolvedValue(undefined),
            begin: jest
              .fn()
              .mockImplementation(
                async (
                  userId: number,
                  key: string,
                  hash: string,
                  items: unknown[],
                  total: number,
                ) => ({
                  created: true,
                  operation: {
                    id: '00000000-0000-4000-8000-000000000001',
                    user_id: userId,
                    idempotency_key: key,
                    request_hash: hash,
                    items,
                    total_amount: String(total),
                    status: 'PENDING',
                  },
                }),
              ),
            cancelPendingCreation: jest.fn().mockResolvedValue(undefined),
            enqueueRelease: jest.fn().mockResolvedValue(undefined),
            tryCompensate: jest.fn().mockResolvedValue(undefined),
          },
        },
      ],
    });
  });

  afterEach(async () => {
    await harness?.app.close();
  });

  describe('placing an order', () => {
    it('prices the lines from the catalogue and totals them', async () => {
      const emit = jest.spyOn(harness.app.get(EventEmitter2), 'emit');
      const response = await request(harness.app.getHttpServer())
        .post('/orders')
        .send({
          items: [
            { productId: 1, quantity: 2 },
            { productId: 2, quantity: 3 },
          ],
        })
        .expect(201);

      // 125.00 * 2 + 19.99 * 3 = 309.97
      expect(response.body).toMatchObject({
        userId: CUSTOMER.id,
        status: OrderStatus.PENDING,
        totalAmount: 309.97,
      });
      expect(response.body.orderNumber).toMatch(/^ORD-\d{8}-[A-Z2-9]{6}$/);
      expect(response.body.items).toHaveLength(2);
      const outboxInserts = transactionQuery.mock.calls.filter(
        ([sql]) => (sql as string).startsWith('INSERT INTO order_email_outbox'),
      );
      expect(outboxInserts).toHaveLength(1);
      const [, [orderId, payload]] = outboxInserts[0];
      expect(orderId).toBe(response.body.id);
      expect(JSON.parse(payload)).toMatchObject({
        orderId,
        customerEmail: CUSTOMER.email,
        items: [{ productId: 1, productName: 'Product 1' }, { productId: 2, productName: 'Product 2' }],
      });
      expect(response.body.items[0]).toMatchObject({
        productId: 1,
        quantity: 2,
        unitPrice: 125,
        lineTotal: 250,
      });
      expect(emit).toHaveBeenCalledWith(
        'order.created',
        expect.objectContaining({
          orderId: response.body.id,
          userId: CUSTOMER.id,
          customerEmail: CUSTOMER.email,
          totalAmount: 309.97,
        }),
      );
      expect(orderRepository.save.mock.invocationCallOrder[0]).toBeLessThan(
        emit.mock.invocationCallOrder[0],
      );
    });

    it('does not announce an order rejected by Inventory', async () => {
      const emit = jest.spyOn(harness.app.get(EventEmitter2), 'emit');
      jest
        .spyOn(harness.app.get(InventoryClient), 'reserveStock')
        .mockRejectedValueOnce({
          code: 9,
          details: 'Insufficient stock for product 1',
        });
      await request(harness.app.getHttpServer())
        .post('/orders')
        .send({ items: [{ productId: 1, quantity: 1 }] })
        .expect(409);
      expect(orderRepository.save).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();
      expect(transactionQuery).not.toHaveBeenCalled();
    });

    it('always records the authenticated user as the owner', async () => {
      harness.actAs(OTHER_CUSTOMER);

      await request(harness.app.getHttpServer())
        .post('/orders')
        .send({ items: [{ productId: 1, quantity: 1 }] })
        .expect(201);

      const saved = orderRepository.save.mock.calls[0][0] as OrderEntity;
      expect(saved.userId).toBe(OTHER_CUSTOMER.id);
    });

    it('rejects a price supplied by the client', async () => {
      await request(harness.app.getHttpServer())
        .post('/orders')
        .send({ items: [{ productId: 1, quantity: 1, unitPrice: 0.01 }] })
        .expect(400);
    });

    it('rejects the same product twice in one order', async () => {
      await request(harness.app.getHttpServer())
        .post('/orders')
        .send({
          items: [
            { productId: 1, quantity: 1 },
            { productId: 1, quantity: 2 },
          ],
        })
        .expect(400);
    });

    it('returns 404 for a product that does not exist', async () => {
      await request(harness.app.getHttpServer())
        .post('/orders')
        .send({ items: [{ productId: 999, quantity: 1 }] })
        .expect(404);
    });

    it('returns 400 for a product that is not on sale', async () => {
      await request(harness.app.getHttpServer())
        .post('/orders')
        .send({ items: [{ productId: 3, quantity: 1 }] })
        .expect(400);
    });

    it.each([
      { items: [] },
      { items: [{ productId: 1, quantity: 0 }] },
      { items: [{ productId: 1, quantity: 1.5 }] },
      { items: [{ productId: 0, quantity: 1 }] },
      { items: [{ quantity: 1 }] },
      { items: 'everything' },
    ])('rejects the invalid order body %o', async (body) => {
      await request(harness.app.getHttpServer())
        .post('/orders')
        .send(body)
        .expect(400);
    });
  });

  describe('ownership of orders', () => {
    it('scopes a customer list to their own orders', async () => {
      const response = await request(harness.app.getHttpServer())
        .get('/orders')
        .expect(200);

      const args = orderRepository.find.mock.calls[0][0] as FindArgs;
      expect(args.where?.userId).toBe(CUSTOMER.id);
      expect(orderRepository.count).toHaveBeenCalledWith({
        where: { userId: CUSTOMER.id },
      });
      expect(response.body.data).toHaveLength(1);
      expect(response.body.data[0].userId).toBe(CUSTOMER.id);
    });

    it('refuses a customer that asks for another user orders', async () => {
      const response = await request(harness.app.getHttpServer())
        .get(`/orders?userId=${OTHER_CUSTOMER.id}`)
        .expect(403);

      expect(response.body).toMatchObject({ statusCode: 403 });
      expect(orderRepository.find).not.toHaveBeenCalled();
      expect(orderRepository.count).not.toHaveBeenCalled();
    });

    it('lets a RESPONSIBLE user read every order and filter by user', async () => {
      harness.actAs(RESPONSIBLE);

      const all = await request(harness.app.getHttpServer())
        .get('/orders')
        .expect(200);
      expect(all.body.data).toHaveLength(2);
      expect(orderRepository.count).toHaveBeenNthCalledWith(1, { where: {} });

      await request(harness.app.getHttpServer())
        .get(`/orders?userId=${OTHER_CUSTOMER.id}`)
        .expect(200);
      const args = orderRepository.find.mock.calls[1][0] as FindArgs;
      expect(args.where?.userId).toBe(OTHER_CUSTOMER.id);
      expect(orderRepository.count).toHaveBeenNthCalledWith(2, {
        where: { userId: OTHER_CUSTOMER.id },
      });
    });

    it('refuses a customer reading an order that belongs to someone else', async () => {
      const response = await request(harness.app.getHttpServer())
        .get('/orders/2')
        .expect(403);

      expect(response.body.message).toContain('another user');
    });

    it('lets a customer read their own order', async () => {
      const response = await request(harness.app.getHttpServer())
        .get('/orders/1')
        .expect(200);
      expect(response.body.id).toBe(1);
      expect(response.body.items).toHaveLength(1);
      expect(orderRepository.find).toHaveBeenCalledWith({
        where: { id: 1 },
        relations: { items: { product: true } },
      });
    });

    it('lets a RESPONSIBLE user read any order', async () => {
      harness.actAs(RESPONSIBLE);
      await request(harness.app.getHttpServer()).get('/orders/2').expect(200);
    });

    it('returns 404 for an unknown order and 400 for a non-numeric id', async () => {
      harness.actAs(RESPONSIBLE);
      await request(harness.app.getHttpServer()).get('/orders/999').expect(404);
      await request(harness.app.getHttpServer()).get('/orders/abc').expect(400);
    });

    it('filters a page by status and keeps the ordering deterministic', async () => {
      const response = await request(harness.app.getHttpServer())
        .get('/orders?status=PENDING&page=2&limit=5')
        .expect(200);

      const args = orderRepository.find.mock.calls[0][0] as FindArgs;
      expect(args.where?.status).toBe(OrderStatus.PENDING);
      expect(args.skip).toBe(5);
      expect(args.take).toBe(5);
      expect(args.order).toEqual({ createdAt: 'DESC', id: 'DESC' });
      expect(args.relations).toEqual({ items: { product: true } });
      expect(orderRepository.find).toHaveBeenCalledTimes(1);
      expect(orderRepository.count).toHaveBeenCalledTimes(1);
      expect(orderRepository.count).toHaveBeenCalledWith({
        where: { userId: CUSTOMER.id, status: OrderStatus.PENDING },
      });
      expect(response.body.data).toEqual([]);
      expect(response.body.meta).toMatchObject({ total: 1, page: 2, limit: 5 });
    });

    it('rejects an unknown status value', async () => {
      await request(harness.app.getHttpServer())
        .get('/orders?status=ARCHIVED')
        .expect(400);
    });
  });

  describe('changing the status of an order', () => {
    it('refuses a customer changing the status of their own order', async () => {
      await request(harness.app.getHttpServer())
        .patch('/orders/1/status')
        .send({ status: OrderStatus.CONFIRMED })
        .expect(403);
    });

    it('lets a RESPONSIBLE user confirm a pending order', async () => {
      harness.actAs(RESPONSIBLE);

      const response = await request(harness.app.getHttpServer())
        .patch('/orders/1/status')
        .send({ status: OrderStatus.CONFIRMED })
        .expect(200);

      expect(response.body.status).toBe(OrderStatus.CONFIRMED);
    });

    it('rejects a move that skips a step', async () => {
      harness.actAs(RESPONSIBLE);

      const response = await request(harness.app.getHttpServer())
        .patch('/orders/1/status')
        .send({ status: OrderStatus.DELIVERED })
        .expect(409);

      expect(response.body.message).toContain('cannot move from PENDING');
    });

    it('rejects any move out of a final status', async () => {
      harness.actAs(RESPONSIBLE);
      orders[0].status = OrderStatus.CANCELLED;

      await request(harness.app.getHttpServer())
        .patch('/orders/1/status')
        .send({ status: OrderStatus.CONFIRMED })
        .expect(409);
    });

    it('rejects an unknown status', async () => {
      harness.actAs(RESPONSIBLE);
      await request(harness.app.getHttpServer())
        .patch('/orders/1/status')
        .send({ status: 'ARCHIVED' })
        .expect(400);
    });
  });

  describe('deleting an order', () => {
    it('refuses a customer deleting their own order', async () => {
      await request(harness.app.getHttpServer())
        .delete('/orders/1')
        .expect(403);
      expect(orderRepository.remove).not.toHaveBeenCalled();
    });

    it('lets a RESPONSIBLE user delete an order', async () => {
      harness.actAs(RESPONSIBLE);
      await request(harness.app.getHttpServer())
        .delete('/orders/1')
        .expect(204);
      expect(orderRepository.remove).toHaveBeenCalled();
    });
  });
});
