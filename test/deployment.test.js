import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { databaseConnectionOptions, validateDeployment } from '../src/config/deployment.js';
import { loadConfig } from '../src/config/index.js';

function productionEnvironment() {
  const databaseUrl = new URL('postgresql://database.example.test/app');
  databaseUrl.username = randomUUID();
  databaseUrl.password = randomUUID();
  return {
    NODE_ENV: 'production', DATABASE_URL: databaseUrl.href, APP_BASE_URL: 'https://app.example.test',
    EMAIL_PROVIDER: 'resend', RESEND_API_KEY: randomUUID(), NOTIFICATION_EMAIL_FROM: 'notifications@example.test',
    ...Object.fromEntries(['EMAIL_TOKEN_ENCRYPTION_KEY', 'MFA_ENCRYPTION_KEY', 'GUEST_DATA_ENCRYPTION_KEY', 'WEBHOOK_SECRET_ENCRYPTION_KEY']
      .map((name) => [name, randomBytes(32).toString('base64')])),
  };
}

test('production refuses missing critical settings without echoing their values', () => {
  const env = productionEnvironment();
  assert.doesNotThrow(() => validateDeployment(env));
  for (const name of Object.keys(env).filter((name) => name !== 'NODE_ENV')) {
    const incomplete = { ...env };
    delete incomplete[name];
    assert.throws(() => validateDeployment(incomplete), new RegExp(name));
  }
  const credential = randomUUID();
  assert.throws(() => validateDeployment({ ...env, APP_BASE_URL: credential }), (error) => {
    assert.equal(String(error).includes(credential), false);
    return true;
  });
});

test('production requires distinct encryption keys, verified email and secure receiver URLs', () => {
  const env = productionEnvironment();
  assert.throws(() => validateDeployment({ ...env, MFA_ENCRYPTION_KEY: env.EMAIL_TOKEN_ENCRYPTION_KEY }), /encryptionKeys/);
  assert.throws(() => validateDeployment({ ...env, EMAIL_VERIFICATION_REQUIRED: 'false' }), /EMAIL_VERIFICATION_REQUIRED/);
  assert.throws(() => validateDeployment({ ...env, WEBHOOK_ALLOW_INSECURE_URLS: 'true' }), /WEBHOOK_ALLOW_INSECURE_URLS/);
  assert.throws(() => validateDeployment({ ...env, EMAIL_PROVIDER: 'smtp' }), /SMTP_PASS/);
  assert.throws(() => validateDeployment({ ...env, STORAGE_PROVIDER: 's3' }), /MALWARE_SCANNER/);
  assert.throws(() => validateDeployment({ ...env, DEBUG: '*' }), /Debug/);
  assert.throws(() => validateDeployment({ ...env, NODE_OPTIONS: '--inspect' }), /inspector/);
  assert.throws(() => validateDeployment({ ...env, NODE_TLS_REJECT_UNAUTHORIZED: '0' }), /TLS/);
  assert.throws(() => validateDeployment({ ...env, CORS_ALLOWED_ORIGINS: '*' }), /CORS_ALLOWED_ORIGINS/);
  assert.throws(() => validateDeployment({ ...env, CORS_ALLOWED_ORIGINS: 'http://frontend.example.test' }), /HTTPS/);
  assert.doesNotThrow(() => validateDeployment({ NODE_ENV: 'development' }));
});

test('production database options enforce authenticated certificate-verified TLS', () => {
  const env = productionEnvironment();
  for (const mode of ['require', 'verify-full']) {
    const url = new URL(env.DATABASE_URL);
    url.searchParams.set('sslmode', mode);
    const options = databaseConnectionOptions(url.href, { production: true });
    assert.deepEqual(options.ssl, { rejectUnauthorized: true });
    assert.equal(new URL(options.connectionString).searchParams.has('sslmode'), false);
  }
  const unsafe = new URL(env.DATABASE_URL);
  unsafe.searchParams.set('sslmode', 'disable');
  assert.throws(() => databaseConnectionOptions(unsafe.href, { production: true }), /TLS/);
  unsafe.searchParams.delete('sslmode');
  unsafe.password = 'postgres';
  assert.throws(() => databaseConnectionOptions(unsafe.href, { production: true }), /default/);
});

test('authentication rate limits cannot be configured weaker than the deployment policy', () => {
  const { rateLimits } = loadConfig({});
  assert.deepEqual(rateLimits.auth, { windowMs: 60000, limit: 5 });
  assert.deepEqual(rateLimits.emailAction, { windowMs: 3600000, limit: 3 });
  assert.deepEqual(rateLimits.mfa, { windowMs: 60000, limit: 5 });
  for (const settings of [{ AUTH_RATE_LIMIT_MAX: '6' }, { EMAIL_ACTION_RATE_LIMIT_MAX: '4' }, { EMAIL_ACTION_RATE_LIMIT_WINDOW_MINUTES: '1' }, { MFA_RATE_LIMIT_MAX: '6' }]) {
    assert.throws(() => loadConfig(settings), /Invalid environment settings/);
  }
  assert.throws(() => loadConfig({ TRUST_PROXY: 'true' }), /TRUST_PROXY/);
  assert.throws(() => loadConfig({ TRUST_PROXY: '0.0.0.0/0' }), /TRUST_PROXY/);
  assert.throws(() => loadConfig({ CORS_ALLOWED_ORIGINS: '*' }), /CORS_ALLOWED_ORIGINS/);
});