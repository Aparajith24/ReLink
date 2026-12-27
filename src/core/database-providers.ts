import type { RuntimeDependencyConfig } from "./types.js";

export interface ProvisionedService {
  dependency: RuntimeDependencyConfig;
  env: Record<string, string>;
  warning: string;
}

/**
 * Small provider boundary for local throwaway infrastructure started inside
 * the verification sandbox. Providers only describe startup command, env,
 * readiness and connection aliases; lifecycle/cleanup stays in the executor.
 */
export interface DatabaseProvider {
  id: string;
  serviceNames: readonly string[];
  provision(): ProvisionedService;
  resolveRequiredEnv?(key: string): string | undefined;
}

const MYSQL_URL = "mysql://relink:relink@127.0.0.1:3306/relink";
const MONGO_URL = "mongodb://127.0.0.1:27017/relink";
const POSTGRES_URL = "postgresql://relink:relink@127.0.0.1:5432/relink";
const REDIS_URL = "redis://127.0.0.1:6379";

export const DATABASE_PROVIDERS: readonly DatabaseProvider[] = [
  {
    id: "postgres",
    serviceNames: ["postgres", "postgresql"],
    provision: () => ({
      dependency: {
        name: "postgres",
        command: ["relink-postgres"],
        env: { POSTGRES_USER: "relink", POSTGRES_DB: "relink" },
        port: 5432,
        portEnv: "PGPORT",
        readiness: { type: "tcp" },
        startupTimeoutMs: 30_000,
      },
      env: {
        DATABASE_URL: POSTGRES_URL,
        PGHOST: "127.0.0.1",
        PGPORT: "5432",
        PGUSER: "relink",
        PGPASSWORD: "relink",
        PGDATABASE: "relink",
      },
      warning: "AUTO_SERVICE_PROVISIONED: postgres (relink-postgres) with local throwaway credentials",
    }),
    resolveRequiredEnv: (key) => {
      if (/^(?:DATABASE_URL|DB_URL)$/i.test(key)) return POSTGRES_URL;
      if (/^(?:PG_?URL|POSTGRES_?URL)$/i.test(key)) return POSTGRES_URL;
      if (/^(?:PG|POSTGRES)_?HOST$/i.test(key)) return "127.0.0.1";
      if (/^(?:PG|POSTGRES)_?PORT$/i.test(key)) return "5432";
      if (/^(?:PG|POSTGRES)_?(?:USER|USERNAME)$/i.test(key)) return "relink";
      if (/^(?:PG|POSTGRES)_?(?:PASSWORD|PASS)$/i.test(key)) return "relink";
      if (/^(?:PG|POSTGRES)_?(?:DATABASE|DB|NAME)$/i.test(key)) return "relink";
      return undefined;
    },
  },
  {
    id: "mysql",
    serviceNames: ["mysql", "mariadb"],
    provision: () => ({
      dependency: {
        name: "mysql",
        command: ["relink-mysql"],
        env: { MYSQL_USER: "relink", MYSQL_PASSWORD: "relink", MYSQL_DATABASE: "relink" },
        port: 3306,
        portEnv: "MYSQL_PORT",
        readiness: { type: "tcp" },
        startupTimeoutMs: 30_000,
      },
      env: {
        DATABASE_URL: MYSQL_URL,
        DB_URL: MYSQL_URL,
        MYSQL_URL,
        MYSQL_HOST: "127.0.0.1",
        MYSQL_PORT: "3306",
        MYSQL_USER: "relink",
        MYSQL_PASSWORD: "relink",
        MYSQL_DATABASE: "relink",
        DB_HOST: "127.0.0.1",
        DB_PORT: "3306",
        DB_USER: "relink",
        DB_PASSWORD: "relink",
        DB_NAME: "relink",
      },
      warning: "AUTO_SERVICE_PROVISIONED: mysql (relink-mysql) with local throwaway credentials",
    }),
    resolveRequiredEnv: (key) => {
      if (/^(?:MYSQL|MARIADB|DB)_?(?:URL|URI)$/i.test(key)) return MYSQL_URL;
      if (/^(?:MYSQL|MARIADB|DB)_?HOST$/i.test(key)) return "127.0.0.1";
      if (/^(?:MYSQL|MARIADB|DB)_?PORT$/i.test(key)) return "3306";
      if (/^(?:MYSQL|MARIADB|DB)_?(?:USER|USERNAME)$/i.test(key)) return "relink";
      if (/^(?:MYSQL|MARIADB|DB)_?(?:PASSWORD|PASS)$/i.test(key)) return "relink";
      if (/^(?:MYSQL|MARIADB|DB)_?(?:DATABASE|DB|NAME)$/i.test(key)) return "relink";
      return undefined;
    },
  },
  {
    id: "mongodb",
    serviceNames: ["mongodb", "mongo"],
    provision: () => ({
      dependency: {
        name: "mongodb",
        command: ["relink-mongod"],
        env: { MONGO_PORT: "27017" },
        port: 27017,
        portEnv: "MONGO_PORT",
        readiness: { type: "tcp" },
        startupTimeoutMs: 30_000,
      },
      env: {
        MONGODB_URL: MONGO_URL,
        MONGO_URL,
        MONGODB_URI: MONGO_URL,
        MONGO_URI: MONGO_URL,
        DATABASE_URL: MONGO_URL,
      },
      warning: "AUTO_SERVICE_PROVISIONED: mongodb (relink-mongod) with local throwaway database",
    }),
    resolveRequiredEnv: (key) => {
      if (/^(?:MONGO|MONGODB).*(?:URL|URI)$/i.test(key)) return MONGO_URL;
      if (/^(?:MONGO|MONGODB).*HOST$/i.test(key)) return "127.0.0.1";
      if (/^(?:MONGO|MONGODB).*PORT$/i.test(key)) return "27017";
      if (/^(?:MONGO|MONGODB).*(?:DB|DATABASE|NAME)$/i.test(key)) return "relink";
      if (/^(?:MONGO|MONGODB)/i.test(key)) return MONGO_URL;
      return undefined;
    },
  },
  {
    id: "redis",
    serviceNames: ["redis"],
    provision: () => ({
      dependency: {
        name: "redis",
        command: ["redis-server", "--port", "6379", "--save", "", "--appendonly", "no"],
        port: 6379,
        readiness: { type: "tcp" },
        startupTimeoutMs: 15_000,
      },
      env: {
        REDIS_URL,
        REDISTOGO_URL: REDIS_URL,
        REDIS_HOST: "127.0.0.1",
        REDIS_PORT: "6379",
      },
      warning: "AUTO_SERVICE_PROVISIONED: redis",
    }),
    resolveRequiredEnv: (key) => {
      if (/^(?:REDIS|REDISTOGO)_?(?:URL|URI)$/i.test(key)) return REDIS_URL;
      if (/^REDIS_?HOST$/i.test(key)) return "127.0.0.1";
      if (/^REDIS_?PORT$/i.test(key)) return "6379";
      return undefined;
    },
  },
];

export const AUTO_PROVISIONED_SERVICES = new Set(
  DATABASE_PROVIDERS.flatMap((provider) => provider.serviceNames)
);

export interface ProvisionedAutoServices {
  dependencies: RuntimeDependencyConfig[];
  env: Record<string, string>;
  warnings: string[];
}

export function provisionAutoServices(
  services: string[],
  requiredEnvKeys: string[]
): ProvisionedAutoServices {
  const selected = new Set(services);
  const dependencies: RuntimeDependencyConfig[] = [];
  const env: Record<string, string> = {};
  const warnings: string[] = [];

  for (const provider of DATABASE_PROVIDERS) {
    if (!provider.serviceNames.some((name) => selected.has(name))) continue;
    const provisioned = provider.provision();
    dependencies.push(provisioned.dependency);
    for (const [key, value] of Object.entries(provisioned.env)) {
      if (key === "DATABASE_URL" && env.DATABASE_URL !== undefined) continue;
      env[key] = value;
    }
    warnings.push(provisioned.warning);
  }

  for (const key of requiredEnvKeys) {
    if (env[key] !== undefined) continue;
    for (const provider of DATABASE_PROVIDERS) {
      if (!provider.resolveRequiredEnv) continue;
      if (!provider.serviceNames.some((name) => selected.has(name))) continue;
      const value = provider.resolveRequiredEnv(key);
      if (value !== undefined) {
        env[key] = value;
        break;
      }
    }
  }

  return { dependencies, env, warnings };
}
