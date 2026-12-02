import {
  Injectable,
  Logger,
  Module,
  ServiceUnavailableException,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ThrottlerStorageService, type ThrottlerStorage } from '@nestjs/throttler';
import { Redis } from 'ioredis';
import { randomUUID } from 'node:crypto';

// Redis evaluates the complete sliding-window update atomically across replicas.
// TTLs use the Redis clock and expire even while every API is stopped.
const INCREMENT = `
local nowParts = redis.call('TIME')
local now = tonumber(nowParts[1]) * 1000 + math.floor(tonumber(nowParts[2]) / 1000)
local ttl, limit, block = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3])
local blocked = redis.call('PTTL', KEYS[2])
if blocked > 0 then
  return {limit + 1, math.ceil(blocked / 1000), 1, math.ceil(blocked / 1000)}
end
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - ttl)
local hits = redis.call('ZCARD', KEYS[1])
if hits >= limit then
  if block > 0 then
    redis.call('SET', KEYS[2], '1', 'PX', block)
    redis.call('DEL', KEYS[1])
    return {hits + 1, math.ceil(ttl / 1000), 1, math.ceil(block / 1000)}
  end
  local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
  local remaining = math.max(1, math.ceil((tonumber(oldest[2]) + ttl - now) / 1000))
  return {hits + 1, remaining, 1, remaining}
end
redis.call('ZADD', KEYS[1], now, ARGV[4])
redis.call('PEXPIRE', KEYS[1], ttl)
return {hits + 1, math.ceil(ttl / 1000), 0, 0}
`;

@Injectable()
export class RateLimitStorage implements ThrottlerStorage, OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RateLimitStorage.name);
  private readonly redis?: Redis;
  private readonly memory?: ThrottlerStorageService;
  private connecting?: Promise<void>;

  constructor(config: ConfigService) {
    const url = config.get<string>('RATE_LIMIT_REDIS_URL');
    if (url) {
      this.redis = new Redis(url, {
        lazyConnect: true,
        enableOfflineQueue: false,
        connectTimeout: 1000,
        commandTimeout: 1000,
        maxRetriesPerRequest: 1,
      });
      this.redis.on('error', () => this.logger.warn('Shared rate-limit storage unavailable'));
    } else {
      this.memory = new ThrottlerStorageService();
    }
  }

  async onModuleInit(): Promise<void> {
    // Nest exposes this same instance under the Throttler storage token too.
    // Both providers can receive the lifecycle hook; open only one connection.
    if (this.redis) {
      this.connecting ??= this.redis.connect();
      await this.connecting;
    }
  }

  async increment(key: string, ttl: number, limit: number, blockDuration: number, name: string) {
    if (this.memory) return this.memory.increment(key, ttl, limit, blockDuration, name);
    try {
      const prefix = `http-rate:{${name}:${key}}`;
      const [totalHits, timeToExpire, blocked, timeToBlockExpire] = await this.redis!.eval(
        INCREMENT, 2, `${prefix}:hits`, `${prefix}:blocked`,
        ttl, limit, blockDuration, randomUUID(),
      ) as number[];
      return { totalHits, timeToExpire, isBlocked: blocked === 1, timeToBlockExpire };
    } catch {
      // Returning 503 keeps a Redis outage from bypassing the shared limit.
      throw new ServiceUnavailableException('Request limiting is temporarily unavailable');
    }
  }

  onModuleDestroy(): void {
    this.redis?.disconnect();
    this.memory?.onApplicationShutdown();
  }
}

@Module({ providers: [RateLimitStorage], exports: [RateLimitStorage] })
export class RateLimitStorageModule {}
