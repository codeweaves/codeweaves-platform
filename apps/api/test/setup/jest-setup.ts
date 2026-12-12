import * as fs from "fs";
import * as path from "path";
import * as fc from "fast-check";

/**
 * Jest setup file - runs before each test file.
 * Loads database connection info from temp file created by global setup.
 */

// Load database connection info for worker processes
const connectionFile = path.join(__dirname, ".db-connection.json");
if (fs.existsSync(connectionFile)) {
  const connectionInfo = JSON.parse(fs.readFileSync(connectionFile, "utf-8"));
  process.env.DATABASE_HOST = connectionInfo.host;
  process.env.DATABASE_PORT = connectionInfo.port.toString();
  process.env.DATABASE_NAME = connectionInfo.database;
  process.env.DATABASE_USER = connectionInfo.username;
  process.env.DATABASE_PASSWORD = connectionInfo.password;
  process.env.DATABASE_URL = connectionInfo.connectionUri;
}

// Property tests (test/properties) use one fixed seed so a run is repeatable
// and CI cannot fail on a seed nobody can reproduce. To search for new
// counterexamples, run with another seed: FC_SEED=12345 bun run test
fc.configureGlobal({ seed: Number(process.env.FC_SEED ?? 20261212) });

// Set test environment
process.env.NODE_ENV = "test";

// Analytics results are reused for a few seconds in production. Specs call the
// same method with different mocked rows, so reuse is off unless a spec turns
// it on (see test/utils/analytics-cache.spec.ts).
process.env.ANALYTICS_CACHE_TTL_MS = "0";

// Increase timeout for database operations
jest.setTimeout(30000);

// Global test utilities
beforeAll(async () => {
  // Add any global setup needed before all tests in a file
});

afterAll(async () => {
  // Add any global cleanup needed after all tests in a file
});

// Clean state between tests
beforeEach(() => {
  jest.clearAllMocks();
});
