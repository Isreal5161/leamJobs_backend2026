import request from 'supertest';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-auth-preparse-limit-secret';
process.env.JWT_ISSUER = 'test-issuer';
process.env.JWT_AUDIENCE = 'test-audience';
process.env.DATABASE_URL = 'postgresql://test:test@127.0.0.1:5432/leamjobs_test';
process.env.TERMS_DOCUMENT_VERSION = '1.0';
process.env.PRIVACY_DOCUMENT_VERSION = '1.0';

const { default: app } = await import('../src/app.js');

test('auth IP limits reject excessive requests before parsing request bodies', async () => {
  const responses = [];
  for (let attempt = 0; attempt < 100; attempt += 1) {
    responses.push(await request(app)
      .post('/api/auth/not-a-route')
      .set('Content-Type', 'application/json')
      .send('{}'));
  }

  expect(responses.every((response) => response.status === 404)).toBe(true);

  const limitedResponse = await request(app)
    .post('/api/auth/not-a-route')
    .set('Content-Type', 'application/json')
    .send('{');

  expect(limitedResponse.status).toBe(429);
  expect(limitedResponse.headers['retry-after']).toBeTruthy();
  expect(limitedResponse.body).toEqual({
    success: false,
    error: {
      code: 'AUTH_RATE_LIMITED',
      message: 'Too many authentication attempts. Please try again later.',
    },
  });
}, 120000);
