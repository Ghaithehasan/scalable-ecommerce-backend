import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { Logger, ValidationPipe } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';
import { AllExceptionsFilter } from './common/filters/http-exception.filter';
import { RedisIoAdapter } from './realtime/redis-io.adapter';
import { hostname } from 'node:os';
import type { Request, Response, NextFunction } from 'express';
import { HttpObservability } from './common/observability/http-observability';
import { observe, observabilityLogger } from './common/observability/observability';

/**
 * Origins the browser front end is served from.
 *
 * Set CORS_ORIGINS to a comma-separated list in every deployed environment.
 * When it is unset the API reflects whatever origin asks, which is convenient
 * while developing and too permissive to ship, so it is logged as a warning.
 */
function corsOptions(logger: Logger) {
  const configured = (process.env.CORS_ORIGINS ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

  if (configured.length === 0) {
    logger.warn(
      'CORS_ORIGINS is not set: every origin is allowed. Set it before deploying.',
    );
    // No credentials here: the API authenticates with a Bearer token, not a
    // cookie, and "reflect any origin" plus credentials is a bad combination.
    return { origin: true, credentials: false };
  }

  logger.log(`CORS restricted to: ${configured.join(', ')}`);
  return { origin: configured, credentials: true };
}

async function bootstrap() {
  const loggerOptions = observabilityLogger('api');
  const app = await NestFactory.create(AppModule, { logger: loggerOptions });
  app.enableShutdownHooks();
  const logger = new Logger('Bootstrap');
  const observability = loggerOptions ? new HttpObservability() : undefined;
  if (observability) app.use(observability.middleware);
  const proxyHops = Number(process.env.TRUST_PROXY_HOPS ?? 0);
  if (!Number.isInteger(proxyHops) || proxyHops < 0 || proxyHops > 5) {
    throw new Error('TRUST_PROXY_HOPS must be an integer between 0 and 5');
  }
  app.getHttpAdapter().getInstance().set('trust proxy', proxyHops);
  if (process.env.EXPOSE_INSTANCE_ID === 'true') {
    app.use((_request: Request, response: Response, next: NextFunction) => {
      response.setHeader('X-App-Instance', hostname());
      next();
    });
  }

  app.use(
    helmet({
      // Helmet's default is same-origin, which stops a front end on another
      // origin from reading any response. This API serves JSON to exactly
      // that, so the policy has to allow it.
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    }),
  );

  // Without this the browser blocks every call from the front end, and the
  // WebSocket handshake fails too.
  const cors = corsOptions(logger);
  app.enableCors(
    observability ? { ...cors, exposedHeaders: ['X-Correlation-Id'] } : cors,
  );

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  // Every failure leaves the application in the same JSON shape.
  app.useGlobalFilters(new AllExceptionsFilter());

  // Socket.IO shares rooms across instances through Redis when asked to. With
  // a single instance the default in-memory adapter is correct, so this stays
  // opt-in rather than a hard dependency.
  const redisUrl = process.env.REDIS_URL;
  if (process.env.WS_REDIS_ADAPTER === 'true' && redisUrl) {
    const adapter = new RedisIoAdapter(app, redisUrl);
    await adapter.connect();
    app.useWebSocketAdapter(adapter);
  }

  const openApi = new DocumentBuilder()
    .setTitle('Scalable E-Commerce API')
    .setDescription(
      'Requirement 1: users, products and orders over a secured REST API. ' +
        'Authenticate with POST /auth/login and send the returned token as a ' +
        'Bearer token.',
    )
    .setVersion('1.0')
    .addBearerAuth({ type: 'http', scheme: 'bearer', bearerFormat: 'JWT' })
    .addTag('auth', 'Registration, login and the current account')
    .addTag('users', 'User accounts')
    .addTag('categories', 'Product categories')
    .addTag('products', 'Catalogue: products and their images')
    .addTag('orders', 'Orders and order lines')
    .build();

  SwaggerModule.setup(
    'docs',
    app,
    SwaggerModule.createDocument(app, openApi),
    { swaggerOptions: { persistAuthorization: true } },
  );

  await app.listen(process.env.PORT ?? 3000, '0.0.0.0');
  await observability?.listen();
}
void bootstrap().catch((error: unknown) => {
  if (process.env.OBSERVABILITY_ENABLED !== 'true') throw error;
  observe('api.startup.failed', {}, 'error');
  process.exit(1);
});
