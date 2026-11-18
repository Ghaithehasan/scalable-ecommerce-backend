import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, ObjectLiteral, QueryRunner, Repository } from 'typeorm';

/** Explicit, read-only routing. The default DataSource always remains Primary. */
@Injectable()
export class ReplicaReadService implements OnModuleDestroy {
  private readonly logger = new Logger(ReplicaReadService.name);
  private replica?: DataSource;
  private connecting?: Promise<DataSource | null>;
  private retryAfter = 0;
  private closing = false;
  private readonly warned = new Set<string>();

  constructor(
    @InjectDataSource() private readonly primary: DataSource,
    private readonly config: ConfigService,
  ) {}

  async read<E extends ObjectLiteral, T>(
    repository: Repository<E>,
    work: (repository: Repository<E>) => Promise<T>,
  ): Promise<T> {
    if (!this.config.get<string>('DB_REPLICA_HOST')) return work(repository);
    let runner: QueryRunner | undefined;
    let completed = false;
    let result!: T;
    try {
      const replica = await this.connection();
      if (replica) {
        runner = replica.createQueryRunner();
        await runner.connect();
        // Capture after completed earlier writes, not a time-based sticky window.
        const [barrier] = await this.primary.query<{ lsn: string }[]>(
          'SELECT pg_current_wal_lsn()::text AS lsn',
        );
        const [state] = await runner.query(
          `SELECT pg_is_in_recovery() AS standby,
            COALESCE(pg_last_wal_replay_lsn() >= $1::pg_lsn, false) AS caught_up`,
          [barrier.lsn],
        );
        if (state?.standby === true && state.caught_up === true) {
          // Use this same physical connection for the probe and every page query.
          result = await work(runner.manager.getRepository(repository.target));
          completed = true;
        } else {
          this.warnOnce(
            'lag',
            'Replica is behind the Primary or is not a standby; reading Primary',
          );
        }
      }
    } catch {
      this.warnOnce('read', 'Replica read failed; reading Primary');
    } finally {
      if (runner) {
        try {
          await runner.release();
        } catch {
          this.warnOnce('release', 'Could not release a replica connection');
        }
      }
    }
    if (completed) return result;
    // Only pass read operations to this method. Business writes never use it.
    return work(repository);
  }

  private connection(): Promise<DataSource | null> {
    if (this.closing) return Promise.resolve(null);
    if (this.replica?.isInitialized) return Promise.resolve(this.replica);
    if (this.connecting) return this.connecting;
    if (Date.now() < this.retryAfter) return Promise.resolve(null);
    const base = this.primary.options;
    if (base.type !== 'postgres') return Promise.resolve(null);
    const candidate = new DataSource({
      type: 'postgres',
      host: this.config.getOrThrow<string>('DB_REPLICA_HOST'),
      port: Number(this.config.get<string>('DB_REPLICA_PORT') ?? 5432),
      username: this.config.get<string>('DB_REPLICA_USERNAME') ?? base.username,
      password: this.config.get<string>('DB_REPLICA_PASSWORD') ?? base.password,
      database: base.database,
      ssl: base.ssl,
      entities: this.primary.entityMetadatas.map((metadata) => metadata.target),
      synchronize: false,
      migrationsRun: false,
      connectTimeoutMS: 500,
      extra: {
        max: 10,
        connectionTimeoutMillis: 500,
        statement_timeout: 5000,
        application_name: 'main-api-replica',
      },
    });
    this.connecting = candidate
      .initialize()
      .then((source) => {
        this.replica = source;
        return source;
      })
      .catch(() => {
        this.retryAfter = Date.now() + 1000;
        this.warnOnce('connect', 'Read replica unavailable; reading Primary');
        return null;
      })
      .finally(() => {
        this.connecting = undefined;
      });
    return this.connecting;
  }

  async onModuleDestroy(): Promise<void> {
    this.closing = true;
    await this.connecting;
    if (this.replica?.isInitialized) await this.replica.destroy();
  }

  private warnOnce(reason: string, message: string): void {
    if (!this.warned.has(reason)) {
      this.warned.add(reason);
      this.logger.warn(message);
    }
  }
}
