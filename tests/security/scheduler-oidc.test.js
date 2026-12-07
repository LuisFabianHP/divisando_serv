jest.mock('google-auth-library', () => ({
  OAuth2Client: jest.fn().mockImplementation(() => ({
    verifyIdToken: jest.fn().mockResolvedValue({
      getPayload: () => ({
        email: 'other@example.test',
        email_verified: true,
        iss: 'https://accounts.google.com',
      }),
    }),
  })),
}));

require('module-alias/register');

const validateSchedulerOidc = require('@middlewares/validateSchedulerOidc');

describe('validateSchedulerOidc', () => {
  const req = {
    originalUrl: '/internal/exchange-rates/refresh',
    headers: {},
  };

  beforeEach(() => {
    req.headers = {};
    process.env.SCHEDULER_AUDIENCE = 'https://api.divisando.com/internal/exchange-rates/refresh';
    process.env.SCHEDULER_SERVICE_ACCOUNT_EMAIL = 'scheduler@example.test';
  });

  it('rejects requests without an OIDC token', async () => {
    const next = jest.fn();

    await validateSchedulerOidc(req, {}, next);

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ status: 401 }));
  });

  it('rejects a valid token from another service account', async () => {
    const next = jest.fn();
    req.headers.authorization = 'Bearer test-token';

    await validateSchedulerOidc(req, {}, next);

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ status: 403 }));
  });
});
