// This suite writes fixtures and adds a temporary constraint to simulate a failed insert.
const configuredUrl = process.env.WEEK_PLAN_TEST_DATABASE_URL;
const url = configuredUrl ? new URL(configuredUrl) : null;
if (!url || url.protocol !== 'postgresql:' || url.hostname !== '127.0.0.1' ||
    !url.port || url.port === '5432' || url.pathname !== '/week_plan_isolated' || url.search) {
  throw new Error('Use WEEK_PLAN_TEST_DATABASE_URL for a disposable database week_plan_isolated on 127.0.0.1 and a dedicated port.');
}
process.env.DATABASE_URL = configuredUrl;

module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  testMatch: ['**/weekPlan.contract.integration.ts'],
  testTimeout: 30000,
};
