const express = require('express');
const { triggerExchangeRatesRefreshFromScheduler } = require('@controllers/exchangeController');
const validateSchedulerOidc = require('@middlewares/validateSchedulerOidc');

const router = express.Router();

router.post(
  '/exchange-rates/refresh',
  validateSchedulerOidc,
  triggerExchangeRatesRefreshFromScheduler,
);

module.exports = router;
