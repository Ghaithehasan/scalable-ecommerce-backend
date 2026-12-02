import { INestApplicationContext, Logger } from '@nestjs/common';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { Redis } from 'ioredis';
import type { Server, ServerOptions } from 'socket.io';

/**
 * Makes Socket.IO work behind more than one API instance.
 *
 * A room lives in the memory of the process that owns the socket. With two
 * instances behind a load balancer, a customer connected to instance A and an
 * admin connected to instance B are invisible to each other: when B broadcasts
 * `order.status.changed`, A's customer never hears it.
 *
 * The Redis adapter fixes that by relaying every broadcast through Redis
 * pub/sub, so all instances deliver it. The project already runs Redis for the
 * product cache, so this costs nothing extra.
 *
 * It is optional: with a single instance the default in-memory adapter is
 * correct and faster. Enabled by WS_REDIS_ADAPTER=true.
 */
export class RedisIoAdapter extends IoAdapter {
  private readonly log = new Logger(RedisIoAdapter.name);
  private adapterConstructor?: ReturnType<typeof createAdapter>;
  private clients: Redis[] = [];

  constructor(
    app: INestApplicationContext,
    private readonly redisUrl: string,
  ) {
    super(app);
  }

  async connect(): Promise<void> {
    // Two clients, as the protocol requires: a Redis connection in subscriber
    // mode cannot issue ordinary commands.
    const pubClient = new Redis(this.redisUrl, { lazyConnect: true });
    const subClient = pubClient.duplicate();
    this.clients = [pubClient, subClient];
    for (const client of this.clients) {
      client.on('error', () => this.log.warn('Socket.IO Redis connection unavailable'));
    }

    await pubClient.connect();
    await subClient.connect();

    this.adapterConstructor = createAdapter(pubClient, subClient);
    this.log.log('Socket.IO is sharing rooms through Redis');
  }

  async dispose(): Promise<void> {
    await super.dispose();
    for (const client of this.clients) client.disconnect();
  }

  createIOServer(port: number | undefined, options?: ServerOptions): Server {
    const server = super.createIOServer(port, options) as Server;

    if (this.adapterConstructor) {
      server.adapter(this.adapterConstructor);
    }

    return server;
  }
}
