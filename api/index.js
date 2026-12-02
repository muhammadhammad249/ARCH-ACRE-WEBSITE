export default async function handler(req, res) {
  let app;
  try {
    ({ default: app } = await import('../server/index.js'));
  } catch (error) {
    console.error('Could not initialize the ARCH ACRE API.', error);
    res.statusCode = 503;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ error: 'The service is temporarily unavailable. Please try again shortly.' }));
    return;
  }
  return app(req, res);
}
