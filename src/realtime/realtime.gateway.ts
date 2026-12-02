import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import {
  OnGatewayConnection,
  OnGatewayDisconnect,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import type { Server, Socket } from 'socket.io';

import { UsersService } from '../users/users.service';
import { UserRole } from '../users/enums/user-role.enum';

/**
 * Rooms. A room is just a string the server groups sockets under; a client
 * cannot join one by asking, only by passing the checks below.
 */
export const ADMIN_ROOM = 'admins';
export const userRoom = (userId: number): string => `user:${userId}`;

/** Event names the browser listens for. */
export const WS_ORDER_CREATED = 'order.created';
export const WS_ORDER_STATUS_CHANGED = 'order.status.changed';

interface AuthenticatedSocket extends Socket {
  data: { userId?: number; role?: UserRole; email?: string };
}

/**
 * The WebSocket endpoint.
 *
 * Two channels, as the requirement describes:
 *
 *   user:{id}  the customer's own order-tracking channel. Only that customer
 *              joins it, so one customer can never watch another's orders.
 *   admins     the dashboard. Only a RESPONSIBLE account joins it.
 *
 * Authorisation happens once, at connection time, and the result is stored on
 * the socket. Doing it per message would mean re-reading the database on every
 * broadcast; doing it only on the client would mean not doing it at all.
 */
@WebSocketGateway({
  namespace: '/realtime',
  // A single WebSocket connection stays on its selected replica.
  transports: process.env.WS_WEBSOCKET_ONLY === 'true'
    ? ['websocket'] : ['polling', 'websocket'],
  // Mirrors the REST policy: an explicit list when CORS_ORIGINS is set,
  // otherwise reflect the caller so local tooling and a dev server work.
  cors: {
    origin: process.env.CORS_ORIGINS
      ? process.env.CORS_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean)
      : true,
    credentials: Boolean(process.env.CORS_ORIGINS),
  },
})
export class RealtimeGateway
  implements OnGatewayConnection, OnGatewayDisconnect
{
  private readonly logger = new Logger(RealtimeGateway.name);

  @WebSocketServer()
  server!: Server;

  constructor(
    private readonly jwt: JwtService,
    private readonly users: UsersService,
    private readonly config: ConfigService,
  ) {}

  /**
   * Runs for every new connection. A socket that fails any check is
   * disconnected before it can join anything.
   */
  async handleConnection(client: AuthenticatedSocket): Promise<void> {
    try {
      const token = extractToken(client);

      if (!token) {
        return this.reject(client, 'no token supplied');
      }

      // Verified with the same secret, issuer and audience as the REST API:
      // a WebSocket must not be an easier door into the system than HTTP.
      const payload = await this.jwt.verifyAsync<{
        sub?: string;
        tokenUse?: string;
      }>(token, {
        secret: this.config.get<string>('JWT_SECRET'),
        issuer: this.config.get<string>('JWT_ISSUER') ?? 'ecommerce-api',
        audience: this.config.get<string>('JWT_AUDIENCE') ?? 'ecommerce-client',
      });

      if (payload.tokenUse !== 'access' || !payload.sub) {
        return this.reject(client, 'not an access token');
      }

      // Roles are read from the database, never from the token, so a user
      // demoted a minute ago cannot still hold an admin socket open.
      const user = await this.users.findById(Number(payload.sub));

      if (!user) {
        return this.reject(client, 'the account no longer exists');
      }

      client.data.userId = user.id;
      client.data.role = user.role;
      client.data.email = user.email;

      // Every authenticated user watches their own orders.
      await client.join(userRoom(user.id));

      // Only a RESPONSIBLE account also sees the dashboard feed.
      if (user.role === UserRole.RESPONSIBLE) {
        await client.join(ADMIN_ROOM);
      }

      client.emit('connected', {
        userId: user.id,
        role: user.role,
        rooms: [...client.rooms].filter((room) => room !== client.id),
      });

      this.logger.log(
        `Socket ${client.id} authenticated as user ${user.id} (${user.role})`,
      );
    } catch (error) {
      this.reject(
        client,
        error instanceof Error ? error.message : 'invalid token',
      );
    }
  }

  handleDisconnect(client: AuthenticatedSocket): void {
    if (client.data.userId) {
      this.logger.log(
        `Socket ${client.id} (user ${client.data.userId}) disconnected`,
      );
    }
  }

  /** A new order: the dashboard should show it without a refresh. */
  emitOrderCreated(payload: unknown): void {
    this.server.to(ADMIN_ROOM).emit(WS_ORDER_CREATED, payload);
  }

  /**
   * A status change: the owner sees it on their tracking page, and the
   * dashboard updates its own list.
   */
  emitOrderStatusChanged(userId: number, payload: unknown): void {
    this.server.to(userRoom(userId)).emit(WS_ORDER_STATUS_CHANGED, payload);
    this.server.to(ADMIN_ROOM).emit(WS_ORDER_STATUS_CHANGED, payload);
  }

  private reject(client: AuthenticatedSocket, reason: string): void {
    this.logger.warn(`Rejecting socket ${client.id}: ${reason}`);
    client.emit('unauthorized', { message: reason });
    client.disconnect(true);
  }
}

/**
 * Finds the token wherever the client put it.
 *
 * `auth` is the documented socket.io way. The query string is accepted because
 * some browser clients and proxies make custom headers awkward; it is the same
 * token either way.
 */
function extractToken(client: Socket): string | undefined {
  const fromAuth = (client.handshake.auth as { token?: unknown } | undefined)
    ?.token;
  if (typeof fromAuth === 'string' && fromAuth) {
    return stripBearer(fromAuth);
  }

  const fromQuery = client.handshake.query?.token;
  if (typeof fromQuery === 'string' && fromQuery) {
    return stripBearer(fromQuery);
  }

  const header = client.handshake.headers?.authorization;
  if (typeof header === 'string' && header) {
    return stripBearer(header);
  }

  return undefined;
}

function stripBearer(value: string): string {
  return value.replace(/^Bearer\s+/i, '').trim();
}
