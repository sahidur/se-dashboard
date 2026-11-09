require('ts-node/register/transpile-only');
require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { AllExceptionsFilter } = require('./all-exceptions.filter');
const { HttpException } = require('@nestjs/common');

function host({ res, req }) {
  return {
    switchToHttp: () => ({ getResponse: () => res, getRequest: () => req }),
  };
}

function makeRes() {
  return { statusCode: null, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
}

test('unhandled driver-style errors get a generic 500 (no SQL, PII or paths)', () => {
  const res = makeRes();
  const filter = new AllExceptionsFilter();
  const err = new Error(
    'duplicate key value violates unique constraint "UQ_phone" — Detail: Key (phone)=(+8801711111111) already exists',
  );
  err.detail = 'Key (phone)=(+8801711111111) already exists.';
  err.stack = `Error: boom\n    at Object.<anonymous> (/srv/app/backend/src/users/users.service.ts:12:3)`;
  filter.catch(err, host({ res, req: { method: 'GET', originalUrl: '/api/data-collection-overview' } }));

  assert.equal(res.statusCode, 500);
  assert.equal(res.body.message, 'Internal server error');
  assert.ok(!JSON.stringify(res.body).includes('+8801711111111'));
  assert.ok(!JSON.stringify(res.body).includes('/srv/app'));
  assert.ok(!('detail' in res.body));
  assert.ok(!('stack' in res.body));
});

test('filesystem ENOENT errors never disclose the server directory layout', () => {
  const res = makeRes();
  const filter = new AllExceptionsFilter();
  const err = new Error("ENOENT: no such file or directory, stat '/home/se360app/backend/uploads/report.csv'");
  filter.catch(err, host({ res, req: { method: 'GET', url: '/api/uploads/report.csv' } }));
  assert.equal(res.statusCode, 500);
  assert.equal(res.body.message, 'Internal server error');
  assert.ok(!JSON.stringify(res.body).includes('/home/se360app'));
});

test('known HttpExceptions keep their business message and status', () => {
  const res = makeRes();
  const filter = new AllExceptionsFilter();
  filter.catch(new HttpException('User not found', 404), host({ res, req: { method: 'GET', url: '/api/users/x' } }));
  assert.equal(res.statusCode, 404);
  assert.deepEqual(res.body, { message: 'User not found' });
});

test('validation-style array messages are preserved (field errors are safe)', () => {
  const res = makeRes();
  const filter = new AllExceptionsFilter();
  const body = { statusCode: 400, message: ['phone must be a valid phone number'], error: 'Bad Request' };
  filter.catch(new HttpException(body, 400), host({ res, req: { method: 'POST', url: '/api/users' } }));
  assert.equal(res.statusCode, 400);
  assert.deepEqual(res.body.message, ['phone must be a valid phone number']);
});

test('paths and internal keys are scrubbed from HttpException payloads', () => {
  const res = makeRes();
  const filter = new AllExceptionsFilter();
  filter.catch(
    new HttpException(
      {
        statusCode: 500,
        message: 'Could not write report to /var/www/se360/reports/out.csv',
        stack: 'Error\n    at C:\\app\\backend\\dist\\main.js:1:1',
        detail: 'permission denied',
      },
      500,
    ),
    host({ res, req: { method: 'GET', url: '/api/reports' } }),
  );
  assert.equal(res.statusCode, 500);
  assert.equal(res.body.message, 'Could not write report to [path]');
  assert.ok(!('stack' in res.body));
  assert.ok(!('detail' in res.body));
});
