import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource, Repository } from 'typeorm';
import { ReplicaReadService } from '../src/common/database/replica-read.service';

class Row {}

describe('ReplicaReadService consistency routing', () => {
  let service: ReplicaReadService;
  let primary: { options: object; entityMetadatas: never[]; query: jest.Mock };
  let primaryRepo: { target: typeof Row; find: jest.Mock };
  let replicaRepo: { find: jest.Mock; count: jest.Mock };
  let runner: {
    connect: jest.Mock;
    query: jest.Mock;
    release: jest.Mock;
    manager: { getRepository: jest.Mock };
  };
  let replica: {
    isInitialized: boolean;
    createQueryRunner: jest.Mock;
    destroy: jest.Mock;
  };
  let initialize: jest.SpyInstance;

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    primary = {
      options: { type: 'postgres', database: 'ecommerce' },
      entityMetadatas: [],
      query: jest.fn().mockResolvedValue([{ lsn: '0/20' }]),
    };
    primaryRepo = {
      target: Row,
      find: jest.fn().mockResolvedValue(['primary']),
    };
    replicaRepo = {
      find: jest.fn().mockResolvedValue(['replica']),
      count: jest.fn().mockResolvedValue(7),
    };
    runner = {
      connect: jest.fn().mockResolvedValue(undefined),
      query: jest.fn().mockResolvedValue([{ standby: true, caught_up: true }]),
      release: jest.fn().mockResolvedValue(undefined),
      manager: { getRepository: jest.fn().mockReturnValue(replicaRepo) },
    };
    replica = {
      isInitialized: true,
      createQueryRunner: jest.fn().mockReturnValue(runner),
      destroy: jest.fn().mockResolvedValue(undefined),
    };
    initialize = jest
      .spyOn(DataSource.prototype, 'initialize')
      .mockResolvedValue(replica as never);
    service = new ReplicaReadService(
      primary as unknown as DataSource,
      new ConfigService({ DB_REPLICA_HOST: 'replica' }),
    );
  });

  afterEach(async () => {
    await service.onModuleDestroy();
    jest.restoreAllMocks();
  });
  const read = () =>
    service.read(primaryRepo as unknown as Repository<Row>, async (repo) =>
      repo.find(),
    );

  it('uses the same checked replica connection once it has replayed the Primary WAL barrier', async () => {
    expect(await read()).toEqual(['replica']);
    expect(primary.query).toHaveBeenCalledWith(
      'SELECT pg_current_wal_lsn()::text AS lsn',
    );
    expect(runner.query.mock.calls[0][1]).toEqual(['0/20']);
    expect(runner.manager.getRepository).toHaveBeenCalledWith(Row);
    expect(primaryRepo.find).not.toHaveBeenCalled();
    expect(runner.release).toHaveBeenCalledTimes(1);
  });

  it.each([
    { standby: true, caught_up: false },
    { standby: false, caught_up: true },
    { standby: true, caught_up: null },
  ])('reads Primary when the replica is not safe: %o', async (state) => {
    runner.query.mockResolvedValueOnce([state]);
    expect(await read()).toEqual(['primary']);
    expect(replicaRepo.find).not.toHaveBeenCalled();
    expect(runner.release).toHaveBeenCalledTimes(1);
  });

  it('falls back when the replica probe fails and releases the connection', async () => {
    runner.query.mockRejectedValueOnce(new Error('replica unavailable'));
    expect(await read()).toEqual(['primary']);
    expect(runner.release).toHaveBeenCalledTimes(1);
  });

  it('retries a failed replica read once on Primary', async () => {
    replicaRepo.find.mockRejectedValueOnce(
      new Error('replica connection lost'),
    );
    expect(await read()).toEqual(['primary']);
    expect(primaryRepo.find).toHaveBeenCalledTimes(1);
    expect(runner.release).toHaveBeenCalledTimes(1);
  });

  it('continues serving Primary during connection failure and retries initialization after cooldown', async () => {
    initialize.mockRejectedValueOnce(new Error('offline'));
    expect(await read()).toEqual(['primary']);
    expect(await read()).toEqual(['primary']);
    expect(initialize).toHaveBeenCalledTimes(1);
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 1100);
    expect(await read()).toEqual(['replica']);
    expect(initialize).toHaveBeenCalledTimes(2);
  });

  it('keeps all page queries on the checked repository', async () => {
    const result = await service.read(
      primaryRepo as unknown as Repository<Row>,
      async (repo) => [await repo.find(), await repo.count()],
    );
    expect(result).toEqual([['replica'], 7]);
    expect(replica.createQueryRunner).toHaveBeenCalledTimes(1);
    expect(replicaRepo.count).toHaveBeenCalledTimes(1);
  });

  it('does not hide a Primary database failure', async () => {
    primary.query.mockRejectedValueOnce(new Error('primary unavailable'));
    primaryRepo.find.mockRejectedValueOnce(new Error('primary unavailable'));
    await expect(read()).rejects.toThrow('primary unavailable');
  });

  it('uses the existing repository without extra probes when replica support is disabled', async () => {
    service = new ReplicaReadService(
      primary as unknown as DataSource,
      new ConfigService({}),
    );
    expect(await read()).toEqual(['primary']);
    expect(initialize).not.toHaveBeenCalled();
    expect(primary.query).not.toHaveBeenCalled();
  });
});
