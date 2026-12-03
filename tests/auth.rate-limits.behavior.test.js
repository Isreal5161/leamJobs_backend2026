import express from 'express';
import request from 'supertest';
import { authRateLimiters, authenticatedApiLimiter } from '../src/middleware/authRateLimit.middleware.js';

test('repeated successful logins do not consume failed-login rate-limit buckets', async () => {
  const app = express();
  app.use(express.json());
  app.post('/success', authRateLimiters.login, (req, res) => res.sendStatus(200));
  app.post('/failure', authRateLimiters.login, (req, res) => res.sendStatus(400));

  for (let attempt = 0; attempt < 40; attempt += 1) {
    const response = await request(app).post('/success').send({ email: 'person@example.com' });
    expect(response.status).toBe(200);
  }

  for (let attempt = 0; attempt < 8; attempt += 1) {
    const response = await request(app).post('/failure').send({ email: 'person@example.com' });
    expect(response.status).toBe(400);
  }

  const blocked = await request(app).post('/failure').send({ email: 'person@example.com' });
  expect(blocked.status).toBe(429);
  expect(blocked.headers['retry-after']).toBeTruthy();
});

test('authenticated API limits are per user rather than shared by source IP', async () => {
  const app = express();
  app.get('/protected/:userId', (req, _res, next) => {
    req.user = { sub: req.params.userId };
    next();
  }, authenticatedApiLimiter, (_req, res) => res.sendStatus(200));

  for (let attempt = 0; attempt < 100; attempt += 1) {
    expect((await request(app).get('/protected/account-a')).status).toBe(200);
  }

  const blockedAccountA = await request(app).get('/protected/account-a');
  const accountB = await request(app).get('/protected/account-b');

  expect(blockedAccountA.status).toBe(429);
  expect(blockedAccountA.headers['retry-after']).toBeTruthy();
  expect(accountB.status).toBe(200);
});
