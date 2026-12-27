import fs from "node:fs";
import path from "node:path";
import type {
  EcosystemId,
  RuntimeConfigSnapshot,
  RuntimeDataConfig,
  RuntimeSetupCommand,
} from "./types.js";

export interface DataLifecycleDiscoveryOptions {
  repo: string;
  projectPath: string;
  /** Project-relative POSIX paths. */
  files: string[];
  ecosystem: EcosystemId;
  services: string[];
  packageManager?: string;
  packageScripts?: Record<string, string>;
  packageDependencies?: Record<string, string>;
  packageJson?: Record<string, unknown>;
  manifestText?: string;
  buildSystem?: "maven" | "gradle";
  pythonExecutable?: string;
}

export interface DataLifecycleDiscovery {
  data?: RuntimeDataConfig;
  evidence: string[];
  warnings: string[];
  blockers: string[];
}

type NodePackageManager = "npm" | "pnpm" | "yarn" | "bun";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readText(file: string, maxBytes = 256 * 1024): string | null {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function nodeRunScript(manager: NodePackageManager, script: string): string[] {
  switch (manager) {
    case "pnpm":
      return ["pnpm", "run", script];
    case "yarn":
      return ["yarn", "run", script];
    case "bun":
      return ["bun", "run", script];
    default:
      return ["npm", "run", script];
  }
}

function nodeExec(manager: NodePackageManager, tool: string, args: string[]): string[] {
  switch (manager) {
    case "pnpm":
      return ["pnpm", "exec", tool, ...args];
    case "yarn":
      return ["yarn", tool, ...args];
    case "bun":
      return ["bun", "x", tool, ...args];
    default:
      return ["npx", "--no-install", tool, ...args];
  }
}

function normalizeNodeManager(value: string | undefined): NodePackageManager {
  return value === "pnpm" || value === "yarn" || value === "bun" ? value : "npm";
}

function scriptCommand(scripts: Record<string, string>, names: string[]): { name: string; command: string } | undefined {
  for (const name of names) {
    const value = scripts[name];
    if (typeof value === "string" && value.trim() !== "") return { name, command: value };
  }
  return undefined;
}

function hasPrismaSeedConfig(packageJson: Record<string, unknown> | undefined): boolean {
  if (!packageJson) return false;
  const prisma = packageJson.prisma;
  return isRecord(prisma) && typeof prisma.seed === "string" && prisma.seed.trim() !== "";
}

function hasProjectFile(files: string[], pattern: RegExp): boolean {
  return files.some((file) => pattern.test(file));
}

function findFiles(files: string[], pattern: RegExp): string[] {
  return files.filter((file) => pattern.test(file)).sort();
}

/**
 * Converts typed data setup plus legacy preStart commands into the ordered
 * command list used by both local and Docker runtime execution.
 */
export function runtimeSetupCommands(runtime: RuntimeConfigSnapshot): RuntimeSetupCommand[] {
  const commands: RuntimeSetupCommand[] = [];
  for (const [index, argv] of (runtime.data?.migrate ?? []).entries()) {
    if (argv.length === 0) continue;
    commands.push({ argv, kind: "migrate", label: `runtime-migrate-${index + 1}` });
  }
  for (const [index, argv] of (runtime.data?.seed ?? []).entries()) {
    if (argv.length === 0) continue;
    commands.push({ argv, kind: "seed", label: `runtime-seed-${index + 1}` });
  }
  for (const [index, argv] of (runtime.preStart ?? []).entries()) {
    if (argv.length === 0) continue;
    commands.push({ argv, kind: "setup", label: `runtime-pre-start-${index + 1}` });
  }
  return commands;
}

/**
 * Deterministically discovers safe migration and seed commands from project
 * files and package metadata. It never executes project code and never reads
 * `.env` files or secret values.
 */
export function detectDataLifecycle(options: DataLifecycleDiscoveryOptions): DataLifecycleDiscovery {
  const files = options.files;
  const projectDir = path.resolve(options.repo, options.projectPath);
  const evidence = new Set<string>();
  const warnings = new Set<string>();
  const blockers = new Set<string>();
  const migrate: string[][] = [];
  const seed: string[][] = [];
  const identity = (argv: string[]) => argv.join("\u0000");

  const addMigrate = (argv: string[]) => {
    if (argv.length === 0) return;
    if (!migrate.some((existing) => identity(existing) === identity(argv))) migrate.push(argv);
  };
  const addSeed = (argv: string[]) => {
    if (argv.length === 0) return;
    if (!seed.some((existing) => identity(existing) === identity(argv))) seed.push(argv);
  };
  const addEvidence = (...items: string[]) => {
    for (const item of items) if (item) evidence.add(item);
  };

  if (options.ecosystem === "node") {
    const manager = normalizeNodeManager(options.packageManager);
    const scripts = options.packageScripts ?? {};
    const deps = options.packageDependencies ?? {};
    const packageJson = options.packageJson;

    const genericMigrate = scriptCommand(scripts, ["db:migrate", "migrate", "migrate:db"]);
    const genericSeed = scriptCommand(scripts, ["db:seed", "seed", "seed:db"]);

    const prismaSchema = findFiles(files, /(^|\/)prisma\/schema\.prisma$/);
    const prismaMigrations = findFiles(files, /(^|\/)prisma\/migrations\//);
    const prismaSeedFiles = findFiles(files, /(^|\/)prisma\/seed\.[cm]?[jt]s$/);
    const prismaDetected =
      prismaSchema.length > 0 ||
      prismaMigrations.length > 0 ||
      Boolean(deps.prisma || deps["@prisma/client"]);
    if (prismaDetected) {
      addEvidence(...prismaSchema, ...(prismaMigrations.length > 0 ? ["prisma/migrations"] : []));
      const migrateScript = scriptCommand(scripts, ["db:migrate", "prisma:migrate", "prisma:deploy", "migrate:deploy"]);
      if (migrateScript) {
        addMigrate(nodeRunScript(manager, migrateScript.name));
        addEvidence(`package.json#scripts.${migrateScript.name}`);
      } else if (prismaSchema.length > 0 || prismaMigrations.length > 0) {
        if (deps.prisma || deps["@prisma/client"]) {
          addMigrate(nodeExec(manager, "prisma", ["migrate", "deploy"]));
          addEvidence("command:prisma migrate deploy");
        } else {
          blockers.add(
            "MIGRATION_REQUIRED_NOT_CONFIGURED: Prisma schema/migrations detected but no safe migration command or Prisma CLI dependency was found"
          );
        }
      }

      const seedScript = scriptCommand(scripts, ["db:seed", "prisma:seed", "seed"]);
      if (seedScript) {
        addSeed(nodeRunScript(manager, seedScript.name));
        addEvidence(`package.json#scripts.${seedScript.name}`);
      } else if (hasPrismaSeedConfig(packageJson) && (deps.prisma || deps["@prisma/client"])) {
        addSeed(nodeExec(manager, "prisma", ["db", "seed"]));
        addEvidence("package.json#prisma.seed");
      } else if (prismaSeedFiles.length > 0) {
        addEvidence(...prismaSeedFiles);
        blockers.add(
          "SEED_REQUIRED_NOT_CONFIGURED: Prisma seed file detected but no package script or prisma.seed command is configured"
        );
      }
    }

    const sequelizeDetected =
      Boolean(deps.sequelize || deps["sequelize-cli"]) &&
      (hasProjectFile(files, /^\.sequelizerc$/) ||
        hasProjectFile(files, /(^|\/)migrations\//) ||
        hasProjectFile(files, /(^|\/)seeders\//));
    if (sequelizeDetected) {
      addEvidence("sequelize");
      const migrateScript = scriptCommand(scripts, ["db:migrate", "sequelize:migrate", "migrate"]);
      if (migrateScript) addMigrate(nodeRunScript(manager, migrateScript.name));
      else if (deps["sequelize-cli"]) addMigrate(nodeExec(manager, "sequelize-cli", ["db:migrate"]));
      else blockers.add(
        "MIGRATION_REQUIRED_NOT_CONFIGURED: Sequelize migrations detected but no sequelize-cli dependency or migration script was found"
      );
      const seedScript = scriptCommand(scripts, ["db:seed:all", "sequelize:seed", "seed"]);
      if (seedScript) addSeed(nodeRunScript(manager, seedScript.name));
      else if (hasProjectFile(files, /(^|\/)seeders\//) && deps["sequelize-cli"]) {
        addSeed(nodeExec(manager, "sequelize-cli", ["db:seed:all"]));
      } else if (hasProjectFile(files, /(^|\/)seeders\//)) {
        blockers.add(
          "SEED_REQUIRED_NOT_CONFIGURED: Sequelize seeders detected but no seed command or sequelize-cli dependency was found"
        );
      }
    }

    const typeormDetected =
      Boolean(deps.typeorm) &&
      (hasProjectFile(files, /(^|\/)ormconfig\.(?:json|js|ts|ya?ml)$/) ||
        hasProjectFile(files, /(^|\/)(?:src\/)?migrations\//) ||
        hasProjectFile(files, /(^|\/)data-source\.[cm]?[jt]s$/));
    if (typeormDetected) {
      addEvidence("typeorm");
      const migrateScript = scriptCommand(scripts, ["typeorm:migrate", "migration:run", "db:migrate"]);
      if (migrateScript) addMigrate(nodeRunScript(manager, migrateScript.name));
      else addMigrate(nodeExec(manager, "typeorm", ["migration:run"]));
    }

    const knexDetected =
      Boolean(deps.knex) &&
      (hasProjectFile(files, /(^|\/)knexfile\.[cm]?[jt]s$/) ||
        hasProjectFile(files, /(^|\/)migrations\//) ||
        hasProjectFile(files, /(^|\/)seeds\//));
    if (knexDetected) {
      addEvidence("knex");
      const migrateScript = scriptCommand(scripts, ["db:migrate", "knex:migrate", "migrate"]);
      if (migrateScript) addMigrate(nodeRunScript(manager, migrateScript.name));
      else addMigrate(nodeExec(manager, "knex", ["migrate", "latest"]));
      const seedScript = scriptCommand(scripts, ["db:seed", "knex:seed", "seed"]);
      if (seedScript) addSeed(nodeRunScript(manager, seedScript.name));
      else if (hasProjectFile(files, /(^|\/)seeds\//)) addSeed(nodeExec(manager, "knex", ["seed:run"]));
    }

    const drizzleDetected =
      Boolean(deps["drizzle-kit"]) &&
      (hasProjectFile(files, /(^|\/)drizzle\.config\.[cm]?[jt]s$/) ||
        hasProjectFile(files, /(^|\/)drizzle\//));
    if (drizzleDetected) {
      addEvidence("drizzle");
      const migrateScript = scriptCommand(scripts, ["db:migrate", "drizzle:migrate", "migrate"]);
      if (migrateScript) addMigrate(nodeRunScript(manager, migrateScript.name));
      else addMigrate(nodeExec(manager, "drizzle-kit", ["migrate"]));
    }

    if (migrate.length === 0 && genericMigrate) {
      addMigrate(nodeRunScript(manager, genericMigrate.name));
      addEvidence(`package.json#scripts.${genericMigrate.name}`);
    }
    if (seed.length === 0 && genericSeed) {
      addSeed(nodeRunScript(manager, genericSeed.name));
      addEvidence(`package.json#scripts.${genericSeed.name}`);
    }
  } else if (options.ecosystem === "python") {
    const python = options.pythonExecutable ?? "python3";
    const manifestText = options.manifestText ?? "";
    const managePath = path.join(projectDir, "manage.py");
    const manageText = fs.existsSync(managePath) ? readText(managePath) ?? "" : "";
    const hasDjangoManage =
      files.includes("manage.py") &&
      (/(?:from\s+django|import\s+django|django\.core\.management|DJANGO_SETTINGS_MODULE)/i.test(manageText) ||
        /\bdjango\b/i.test(manifestText));
    if (hasDjangoManage) {
      addMigrate([python, "manage.py", "migrate", "--noinput"]);
      addEvidence("manage.py:migrate");
      const fixtures = findFiles(files, /(^|\/)fixtures\/[^/]+\.(?:json|ya?ml)$/i);
      for (const fixture of fixtures) {
        const marker = "/fixtures/";
        const index = fixture.lastIndexOf(marker);
        const name = (index >= 0 ? fixture.slice(index + marker.length) : path.posix.basename(fixture)).replace(
          /\.(?:json|ya?ml)$/i,
          ""
        );
        if (!name) continue;
        addSeed([python, "manage.py", "loaddata", name]);
        addEvidence(`fixtures:${fixture}`);
      }
      const seedScript = findFiles(files, /(^|\/)(?:scripts?\/)?seed\.py$/i);
      if (seedScript.length > 0 && seed.length === 0) {
        warnings.add(
          `SEED_SCRIPT_NOT_AUTOMATIC: ${seedScript[0]} exists; configure runtime.data.seed explicitly instead of running an arbitrary script`
        );
      }
    }

    const alembicIni = files.includes("alembic.ini");
    const alembicMigrations = hasProjectFile(files, /(^|\/)migrations\/env\.py$/);
    const alembicMentioned = /\balembic\b/i.test(manifestText);
    if (alembicIni || (alembicMigrations && alembicMentioned)) {
      addMigrate([python, "-m", "alembic", "upgrade", "head"]);
      addEvidence(alembicIni ? "alembic.ini" : "migrations/env.py:alembic");
      if (alembicIni && alembicMigrations) addEvidence("migrations/env.py");
    } else if (alembicMigrations) {
      blockers.add(
        "MIGRATION_REQUIRED_NOT_CONFIGURED: migration directory detected but no alembic.ini or safe migration command was configured"
      );
    }

    const flaskMigrateMigrations = hasProjectFile(files, /(^|\/)migrations\/versions\//);
    if (flaskMigrateMigrations && !alembicIni) {
      blockers.add(
        "MIGRATION_REQUIRED_NOT_CONFIGURED: Flask-Migrate migrations detected but no alembic.ini or safe migration command was configured"
      );
    }
  } else if (options.ecosystem === "java-spring") {
    const manifestText = options.manifestText ?? "";
    const isSpringBoot = /spring-boot|springframework\.boot/i.test(manifestText);
    const flyway = /\bflyway\b/i.test(manifestText);
    const flywayFiles = findFiles(files, /(^|\/)src\/main\/resources\/db\/migration\//);
    const liquibase = /\bliquibase\b/i.test(manifestText);
    const liquibaseFiles = findFiles(files, /(^|\/)src\/main\/resources\/db\/changelog\//);
    const schemaSql = findFiles(files, /(^|\/)src\/main\/resources\/schema\.sql$/);
    const dataSql = findFiles(files, /(^|\/)src\/main\/resources\/data\.sql$/);
    if (flyway || flywayFiles.length > 0) {
      addEvidence(...(flywayFiles.length > 0 ? ["src/main/resources/db/migration"] : []));
      if (isSpringBoot) {
        warnings.add("AUTO_DATA_MIGRATION: Flyway migrations are expected to run during Spring Boot startup");
      } else if (options.buildSystem === "maven" && /flyway-maven-plugin/i.test(manifestText)) {
        addMigrate(["mvn", "-q", "-DskipTests", "flyway:migrate"]);
        addEvidence("pom.xml:flyway-maven-plugin");
      } else if (flywayFiles.length > 0) {
        blockers.add(
          "MIGRATION_REQUIRED_NOT_CONFIGURED: Flyway migrations detected but no safe migration command was configured"
        );
      }
    }
    if (liquibase || liquibaseFiles.length > 0) {
      addEvidence(...(liquibaseFiles.length > 0 ? ["src/main/resources/db/changelog"] : []));
      if (isSpringBoot) {
        warnings.add("AUTO_DATA_MIGRATION: Liquibase changesets are expected to run during Spring Boot startup");
      } else if (options.buildSystem === "maven" && /liquibase-maven-plugin/i.test(manifestText)) {
        addMigrate(["mvn", "-q", "-DskipTests", "liquibase:update"]);
        addEvidence("pom.xml:liquibase-maven-plugin");
      } else if (liquibaseFiles.length > 0) {
        blockers.add(
          "MIGRATION_REQUIRED_NOT_CONFIGURED: Liquibase changesets detected but no safe migration command was configured"
        );
      }
    }
    if (schemaSql.length > 0 || dataSql.length > 0) {
      addEvidence(...schemaSql, ...dataSql);
      warnings.add(
        "AUTO_DATA_INIT: Spring SQL initialization files detected; Spring Boot handles them only if initialization is enabled"
      );
    }
  }

  const data: RuntimeDataConfig | undefined =
    migrate.length > 0 || seed.length > 0
      ? {
          reset: "per-ref",
          ...(migrate.length > 0 ? { migrate } : {}),
          ...(seed.length > 0 ? { seed } : {}),
        }
      : undefined;

  return {
    ...(data ? { data } : {}),
    evidence: Array.from(evidence),
    warnings: Array.from(warnings),
    blockers: Array.from(blockers),
  };
}
