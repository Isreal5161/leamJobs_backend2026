import { jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { authRateLimiters, authenticatedApiLimiter } from '../src/middleware/authRateLimit.middleware.js';

const invokeAuthenticatedLimiter = (limiter, userId, ip = '192.0.2.20') => new Promise((resolve, reject) => {
  const response = {
    headersSent: false,
    writableEnded: false,
    statusCode: 200,
    headers: {},
    set(name, value) { this.headers[name.toLowerCase()] = String(value); return this; },
    setHeader(name, value) { this.headers[name.toLowerCase()] = String(value); return this; },
    getHeader(name) { return this.headers[name.toLowerCase()]; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; this.writableEnded = true; resolve(this); return this; },
    send(body) { this.body = body; this.writableEnded = true; resolve(this); return this; },
  };
  const req = {
    ip,
    user: { sub: userId },
    headers: {},
    method: 'GET',
    originalUrl: '/protected',
    path: '/protected',
    app: { get: () => 0 },
  };
  limiter(req, response, () => resolve(response), reject);
});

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

test('authenticated API allows 500 requests per user, rejects 501, and resets after 15 minutes', async () => {
  let now = Date.now();
  const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    for (let attempt = 0; attempt < 500; attempt += 1) {
      expect((await invokeAuthenticatedLimiter(authenticatedApiLimiter, 'account-a')).statusCode).toBe(200);
    }

    const blockedAccountA = await invokeAuthenticatedLimiter(authenticatedApiLimiter, 'account-a');
    const accountB = await invokeAuthenticatedLimiter(authenticatedApiLimiter, 'account-b');

    expect(blockedAccountA.statusCode).toBe(429);
    expect(Number(blockedAccountA.headers['retry-after'])).toBeGreaterThan(0);
    expect(accountB.statusCode).toBe(200);
    expect((await invokeAuthenticatedLimiter(authenticatedApiLimiter, 'account-a', '192.0.2.21')).statusCode).toBe(429);

    now += 15 * 60 * 1000;
    expect((await invokeAuthenticatedLimiter(authenticatedApiLimiter, 'account-a')).statusCode).toBe(200);
  } finally {
    nowSpy.mockRestore();
  }
});
