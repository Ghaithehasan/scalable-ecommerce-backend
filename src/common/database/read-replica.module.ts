import { Global, Module } from '@nestjs/common';
import { ReplicaReadService } from './replica-read.service';

@Global()
@Module({ providers: [ReplicaReadService], exports: [ReplicaReadService] })
export class ReadReplicaModule {}
