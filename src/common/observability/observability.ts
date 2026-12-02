import { AsyncLocalStorage } from 'node:async_hooks';
import { hostname } from 'node:os';
import type { LoggerService } from '@nestjs/common';

export const observabilityEnabled = process.env.OBSERVABILITY_ENABLED === 'true';
export const correlationHeader = 'x-correlation-id';
export const replica = hostname();
const correlation = new AsyncLocalStorage<string>();
let service: 'api' | 'worker' = 'api';

export function correlationId(value: unknown): string | undefined {
  return typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      value,
    )
    ? value
    : undefined;
}

export function withCorrelation<T>(id: string, callback: () => T): T {
  return correlation.run(id, callback);
}

export function currentCorrelation(): string | undefined {
  return correlation.getStore();
}

type Level = 'info' | 'warn' | 'error';
type Fields = {
  correlation_id?: string;
  component?: string;
  method?: string;
  route?: string;
  status_code?: number;
  duration_ms?: number;
  grpc_method?: string;
  grpc_code?: number;
  order_id?: number;
  attempt?: number;
};

/** Callers supply fixed event names and explicitly selected, non-secret fields. */
export function observe(event: string, fields: Fields = {}, level: Level = 'info') {
  if (!observabilityEnabled) return;
  process.stdout.write(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level,
      service,
      replica,
      event,
      ...fields,
      order_id: Number.isSafeInteger(fields.order_id) ? fields.order_id : undefined,
      correlation_id: correlationId(fields.correlation_id ?? currentCorrelation()) ?? null,
    }) + '\n',
  );
}

const components = new Set([
  'Bootstrap', 'NestFactory', 'InstanceLoader', 'NestApplication',
  'RoutesResolver', 'RouterExplorer', 'ExceptionHandler', 'TypeOrmModule',
  'Worker', 'OrderEmailConsumer', 'OrderEmailPublisher', 'RabbitMQService',
  'MailService', 'InventoryClient', 'InventoryOperationsService', 'OrdersService',
  'AllExceptionsFilter', 'ReplicaReadService', 'ProductCacheService',
  'RealtimeGateway', 'RedisRateLimitStorage',
]);

export function observabilityLogger(role: typeof service): LoggerService | undefined {
  if (!observabilityEnabled) return undefined;
  service = role;

  // Nest and third-party messages may contain URL credentials, SQL or a stack.
  // Emit the known component and severity without serializing those arguments.
  const log = (level: Level) => (_message: unknown, ...args: unknown[]) => {
    const context = args.at(-1);
    observe('nest.log', {
      component: typeof context === 'string' && components.has(context) ? context : 'Nest',
    }, level);
  };
  return {
    log: log('info'),
    error: log('error'),
    warn: log('warn'),
    fatal: log('error'),
  };
}
