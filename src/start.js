process.env.NODE_ENV ??= 'production';

try {
  await import('./server.js');
} catch (error) {
  console.error(error.code === 'INVALID_DEPLOYMENT_CONFIG'
    ? error.message
    : 'API startup failed. Check production environment settings, database TLS and service access.');
  process.exitCode = 1;
}