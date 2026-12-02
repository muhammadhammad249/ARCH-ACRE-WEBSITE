const startupComponents = new Map([
  ['ARCH_ACRE_DATABASE_NOT_CONFIGURED', 'database_configuration'],
  ['ARCH_ACRE_DATABASE_UNAVAILABLE', 'database'],
  ['ARCH_ACRE_MAIL_CONFIGURATION', 'email_configuration'],
  ['ERR_MODULE_NOT_FOUND', 'runtime_dependency'],
  ['MODULE_NOT_FOUND', 'runtime_dependency'],
  ['ERR_DLOPEN_FAILED', 'runtime_dependency'],
]);

export default async function handler(req, res) {
  let app;
  try {
    ({ default: app } = await import('../server/index.js'));
  } catch (error) {
    console.error('Could not initialize the ARCH ACRE API.', error);
    res.statusCode = 503;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    const component = startupComponents.get(error?.cause?.code) ?? startupComponents.get(error?.code) ?? 'startup';
    const response = req.url?.split('?', 1)[0] === '/api/health'
      ? { status: 'unavailable', component }
      : { error: 'The service is temporarily unavailable. Please try again shortly.' };
    res.end(JSON.stringify(response));
    return;
  }
  return app(req, res);
}
