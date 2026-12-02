import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { TypeOrmModule } from '@nestjs/typeorm';

import { UsersModule } from './users/users.module';
import { AuthModule } from './auth/auth.module';
import { ProductsModule } from './products/products.module';
import { OrdersModule } from './orders/orders.module';
import { ReadReplicaModule } from './common/database/read-replica.module';
import { JobsModule } from './jobs/jobs.module';
import { MailModule } from './mail/mail.module';
import { RabbitMQModule } from './messaging/rabbitmq.module';
import { RealtimeModule } from './realtime/realtime.module';
import { HealthController } from './common/health.controller';

@Module({
  controllers: [HealthController],
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
    }),

    TypeOrmModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => ({
        type: 'postgres',

        host: configService.getOrThrow<string>('DB_HOST'),
        port: Number(configService.get<string>('DB_PORT') ?? 5432),

        username: configService.getOrThrow<string>('DB_USERNAME'),
        password: configService.getOrThrow<string>('DB_PASSWORD'),
        database: configService.getOrThrow<string>('DB_DATABASE'),

        // Load entities automatically from imported modules
        autoLoadEntities: true,

        // Never synchronize the schema automatically in production
        synchronize: false,
        connectTimeoutMS: 5000,
        extra: {
          statement_timeout: 5000,
          lock_timeout: 3000,
          application_name: 'main-api-primary',
        },

        // Use TLS when connecting to Azure PostgreSQL
        ssl:
          configService.get<string>('DB_SSL') === 'true'
            ? { rejectUnauthorized: true }
            : false,
      }),
    }),

    ReadReplicaModule,
    UsersModule,
    AuthModule,
    ProductsModule,
    OrdersModule,
    // Requirement 4: background jobs and live updates.
    EventEmitterModule.forRoot(),
    RabbitMQModule,
    MailModule,
    JobsModule,
    RealtimeModule,
  ],
})
export class AppModule {}
