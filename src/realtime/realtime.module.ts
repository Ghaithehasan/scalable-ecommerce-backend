import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';

import { UsersModule } from '../users/users.module';
import { RealtimeGateway } from './realtime.gateway';
import { RealtimeListener } from './realtime.listener';

/**
 * JwtModule is registered without options here: the gateway passes the secret,
 * issuer and audience explicitly on every verify, so this module cannot drift
 * away from the settings the REST guards use.
 */
@Module({
  imports: [JwtModule.register({}), UsersModule],
  providers: [RealtimeGateway, RealtimeListener],
  exports: [RealtimeGateway],
})
export class RealtimeModule {}
