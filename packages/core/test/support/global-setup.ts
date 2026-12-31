import { PostgreSqlContainer } from '@testcontainers/postgresql';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    postgresUrl: string;
  }
}

/** One Postgres 18 container for the whole run; each test gets its own database in it. */
export const setup = async (project: TestProject) => {
  const container = await new PostgreSqlContainer('postgres:18-alpine')
    .withCommand(['postgres', '-c', 'fsync=off', '-c', 'synchronous_commit=off'])
    .start();
  project.provide('postgresUrl', container.getConnectionUri());

  return async () => {
    await container.stop();
  };
};
