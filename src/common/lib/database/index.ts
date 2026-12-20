import { AsyncLocalStorage } from 'async_hooks';
import { drizzle, NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import { injectable } from 'tsyringe';
import { CONSTANTS } from '@/common/configuration/constants';
import logger from '@/common/lib/logger';
import path from 'path';

@injectable()
class Database {
  private pool: Pool;
  private root: NodePgDatabase;
  private activeTransaction = new AsyncLocalStorage<NodePgDatabase>();

  constructor() {
    this.pool = new Pool({ connectionString: CONSTANTS.DATABASE_URL });
    this.root = drizzle(this.pool);
  }

  /** The current transaction when inside `transaction()`, otherwise the shared connection pool. */
  get client(): NodePgDatabase {
    return this.activeTransaction.getStore() ?? this.root;
  }

  /**
   * Runs `work` in one transaction: every repository call inside it commits or rolls back together.
   * Await everything inside — fire-and-forget calls belong after it returns.
   */
  transaction<T>(work: () => Promise<T>): Promise<T> {
    return this.client.transaction((tx) =>
      this.activeTransaction.run(tx as unknown as NodePgDatabase, work),
    );
  }

  async migrate(): Promise<void> {
    try {
      await migrate(this.root, { migrationsFolder: path.join(process.cwd(), 'drizzle') });
      logger.info('Database migrations applied successfully.');
    } catch (error) {
      logger.error(`Database migration failed: ${error}`);
      throw error;
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

export default Database;
