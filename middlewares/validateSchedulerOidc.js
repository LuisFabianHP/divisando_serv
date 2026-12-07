const { OAuth2Client } = require('google-auth-library');
const { apiLogger } = require('@utils/logger');

const validateSchedulerOidc = async (req, res, next) => {
  const authorization = req.headers.authorization || '';
  const token = authorization.startsWith('Bearer ')
    ? authorization.slice('Bearer '.length).trim()
    : '';
  const audience = process.env.SCHEDULER_AUDIENCE;
  const allowedEmail = process.env.SCHEDULER_SERVICE_ACCOUNT_EMAIL;

  if (!token) {
    const error = new Error('Token OIDC de Cloud Scheduler requerido.');
    error.status = 401;
    return next(error);
  }

  if (!audience || !allowedEmail) {
    const error = new Error('Autenticación de Cloud Scheduler no configurada.');
    error.status = 500;
    error.userMessage = 'Servicio de programación no disponible.';
    return next(error);
  }

  try {
    const client = new OAuth2Client();
    const ticket = await client.verifyIdToken({ idToken: token, audience });
    const payload = ticket.getPayload();

    if (
      payload?.email !== allowedEmail
      || payload?.email_verified !== true
      || !['accounts.google.com', 'https://accounts.google.com'].includes(payload?.iss)
    ) {
      const error = new Error('Token OIDC de Cloud Scheduler no autorizado.');
      error.status = 403;
      return next(error);
    }

    return next();
  } catch (error) {
    apiLogger.warn('Token OIDC de Cloud Scheduler inválido', {
      route: req.originalUrl,
      message: error.message,
    });
    const authError = new Error('Token OIDC de Cloud Scheduler inválido.');
    authError.status = 403;
    return next(authError);
  }
};

module.exports = validateSchedulerOidc;
