const cron = require('node-cron');
const axios = require('axios');
const ExchangeRate = require('@models/ExchangeRate');
const CurrentExchangeRate = require('@models/CurrentExchangeRate');
const AvailableCurrencies = require('@models/AvailableCurrencies');
const RateChangeAlert = require('@models/RateChangeAlert');
const { taskLogger } = require('@utils/logger');
const taskErrorHandler = require('@middlewares/taskErrorHandler');

// =========================
// Configuración global
// =========================

// Código de error HTTP para límite de solicitudes
const RATE_LIMIT_ERROR = 429;

// Cron schedule para ejecutar la tarea de actualización de tasas
const CRON_SCHEDULE = process.env.EXCHANGE_RATE_CRON || '0 * * * *';

// Monedas por defecto y configuración de entrada
const SAFE_DEFAULT_CURRENCIES = ['USD', 'MXN', 'EUR', 'CAD'];

// Ventanas y umbrales
const RECENT_MINUTES = Number(
  process.env.EXCHANGE_RATE_RECENT_MINUTES || (Number(process.env.EXCHANGE_RATE_RECENT_HOURS || '1') * 60)
);
const RATE_ALERT_MIN_CHANGE_PERCENT = Number(process.env.RATE_ALERT_MIN_CHANGE_PERCENT || '2');
const RATE_ALERTS_ENABLED = String(process.env.RATE_ALERTS_ENABLED || 'true').toLowerCase() === 'true';

// Timeout por petición a la API de tasas y tiempo máximo antes de considerar una corrida colgada
const EXCHANGE_API_TIMEOUT_MS = 15000;
const MAX_RUN_DURATION_MS = 10 * 60 * 1000;

// Estado de ejecución del cron
let exchangeRatesRunning = false;
let exchangeRatesRunStartedAt = 0;
let exchangeRatesRunId = 0;
let exchangeRatesTask = null;
let rateAlertWritesEnabled = RATE_ALERTS_ENABLED;

/**
 * Detecta errores de permisos al insertar alertas de cambio.
 */
const isRateAlertInsertPermissionError = (error) => {
  if (!error || !error.message) return false;
  return /not allowed to do action \[insert\] on \[[^\]]*rateChangeAlerts\]/i.test(error.message);
};

/**
 * Parsea lista de monedas desde variable de entorno.
 */
const parseCurrencyList = (value) => {
  if (!value) return [];
  return value
    .split(',')
    .map((item) => item.trim().toUpperCase())
    .filter(Boolean);
};

const DEFAULT_CURRENCIES = parseCurrencyList(process.env.EXCHANGE_RATE_CURRENCIES);

// Advertencia en log si la configuración es riesgosa
if (DEFAULT_CURRENCIES.length > 10) {
  taskLogger.warn('EXCHANGE_RATE_CURRENCIES tiene más de 10 monedas. Esto puede exceder el límite de tu plan ExchangeRate-API.');
}
if (process.env.EXCHANGE_RATE_CRON && /\*\//.test(process.env.EXCHANGE_RATE_CRON) && process.env.EXCHANGE_RATE_CRON.includes('1')) {
  taskLogger.warn('EXCHANGE_RATE_CRON está configurado para ejecutarse cada minuto. Esto puede causar bloqueos por límite de la API.');
}
if (Number(process.env.EXCHANGE_RATE_RECENT_MINUTES || RECENT_MINUTES) < 30) {
  taskLogger.warn('EXCHANGE_RATE_RECENT_MINUTES es menor a 30. Esto puede causar sobreconsultas y bloqueos por límite de la API.');
}

/**
 * Obtiene lista de monedas disponibles desde la base de datos.
 */
const getCurrenciesFromDb = async () => {
  const result = await AvailableCurrencies.findOne({}).lean();
  return Array.isArray(result?.currencies) ? result.currencies : [];
};

/**
 * Determina la lista final de monedas a procesar.
 */
const getSelectedCurrencies = async () => {
  if (DEFAULT_CURRENCIES.includes('ALL')) {
    const dbList = await getCurrenciesFromDb();
    if (dbList.length > 0) {
      return dbList;
    }

    taskLogger.warn('EXCHANGE_RATE_CURRENCIES=ALL sin datos en DB. Usando defaults seguros.');
    return SAFE_DEFAULT_CURRENCIES;
  }

  return DEFAULT_CURRENCIES.length > 0 ? DEFAULT_CURRENCIES : SAFE_DEFAULT_CURRENCIES;
};

/**
 * Convierte un array de tasas en mapa currency->value para consultas rápidas.
 */
const getRateMap = (rates = []) => {
  const map = new Map();
  rates.forEach((item) => {
    if (item && item.currency && typeof item.value === 'number') {
      map.set(String(item.currency).toUpperCase(), item.value);
    }
  });
  return map;
};

/**
 * Detecta cambios significativos y guarda alertas por par de monedas.
 */
const detectAndStoreRateChanges = async (baseCurrency, currentRates, sourceUpdatedAt) => {
  try {
    if (!rateAlertWritesEnabled) {
      return;
    }

    const previousDoc = await ExchangeRate.findOne({ base_currency: baseCurrency })
      .sort({ createdAt: -1 })
      .select('rates')
      .lean();

    if (!previousDoc || !Array.isArray(previousDoc.rates) || previousDoc.rates.length === 0) {
      return;
    }

    const previousRateMap = getRateMap(previousDoc.rates);
    const alertsToInsert = [];

    for (const current of currentRates) {
      const targetCurrency = String(current.currency || '').toUpperCase();
      const currentRate = current.value;

      if (!targetCurrency || typeof currentRate !== 'number') {
        continue;
      }

      const previousRate = previousRateMap.get(targetCurrency);
      if (typeof previousRate !== 'number' || previousRate <= 0 || previousRate === currentRate) {
        continue;
      }

      const changePercent = ((currentRate - previousRate) / previousRate) * 100;
      if (Math.abs(changePercent) < RATE_ALERT_MIN_CHANGE_PERCENT) {
        continue;
      }

      alertsToInsert.push({
        baseCurrency,
        targetCurrency,
        previousRate,
        currentRate,
        changePercent,
        direction: changePercent > 0 ? 'up' : 'dw',
        sourceUpdatedAt,
      });
    }

    if (alertsToInsert.length > 0) {
      await RateChangeAlert.insertMany(alertsToInsert, { ordered: false });
      taskLogger.info(`Alertas de cambio guardadas para ${baseCurrency}: ${alertsToInsert.length}`);
    }
  } catch (error) {
    if (isRateAlertInsertPermissionError(error)) {
      rateAlertWritesEnabled = false;
      taskLogger.warn(
        'Sin permisos de insert en rateChangeAlerts. Se desactiva temporalmente el guardado de alertas para evitar ruido en logs. '
        + 'Revisa roles MongoDB (readWrite sobre divisandoDB) o define RATE_ALERTS_ENABLED=false.'
      );
      return;
    }

    taskLogger.error(`Error detectando cambios de tasa para ${baseCurrency}: ${error.message}`);
  }
};


/**
 * Verifica si una moneda tiene registros recientes.
 */
async function isCurrencyRecentlyFetched(currency) {
  try {
    // 55 minutos evita saltar la ejecucion siguiente cuando el cron corre a la hora exacta.
    const recentWindowMinutes = Number.isFinite(RECENT_MINUTES) && RECENT_MINUTES > 0 ? RECENT_MINUTES : 55;
    const since = new Date();
    since.setMinutes(since.getMinutes() - recentWindowMinutes);

    const recentRecord = await ExchangeRate.findOne({
      base_currency: currency,
      createdAt: { $gte: since },
    }).sort({ createdAt: -1 }).select('_id createdAt').lean();

    if (recentRecord) {
      taskLogger.info(`La moneda ${currency} ya fue actualizada recientemente.`);
      return true;
    }

    taskLogger.info(`No hay registros recientes para ${currency}.`);
    return false;
  } catch (error) {
    taskLogger.error(`Error al verificar registros recientes para ${currency}: ${error.message}`);
    return false;
  }
}

/**
 * Maneja errores de la API.
 */
function handleApiError(error, baseCurrency) {
  if (error.response && error.response.status === RATE_LIMIT_ERROR) {
    taskLogger.warn(
      `Error 429: Demasiadas solicitudes. Se ha alcanzado el límite de peticiones permitido por la API.`
    );
    throw { status: RATE_LIMIT_ERROR, message: 'Demasiadas solicitudes' };
  } else {
    taskLogger.error(`Error inesperado al procesar ${baseCurrency}: ${error.message}`, {
      stack: error.stack,
    });
    console.error(`Error inesperado al procesar ${baseCurrency}. Consulta los logs para más detalles.`);
    throw error;
  }
}

/**
 * Obtiene tasas de cambio de una moneda base y las guarda en MongoDB.
 */
async function fetchExchangeRatesForCurrency(baseCurrency) {
  try {
    taskLogger.info(`Obteniendo tasas de cambio para ${baseCurrency}...`);

    const API_KEY = process.env.EXCHANGE_RATE_API_KEY;
    const API_URL = process.env.EXCHANGE_RATE_API_URL;

    if (!API_KEY || !API_URL) {
      taskLogger.error('La URL de la API o la clave de la API no están configuradas.');
      return;
    }

    const response = await axios.get(`${API_URL}${API_KEY}/latest/${baseCurrency}`, {
      timeout: EXCHANGE_API_TIMEOUT_MS,
    });
    const rateCount = Object.keys(response.data?.conversion_rates || {}).length;
    taskLogger.info(`Respuesta de la API para ${baseCurrency}: ${rateCount} tasas.`);

    const rates = Object.entries(response.data.conversion_rates).map(([currency, value]) => ({
      currency,
      value,
    }));

    const sourceUpdatedAt = new Date(response.data.time_last_update_utc);

    await detectAndStoreRateChanges(baseCurrency, rates, sourceUpdatedAt);

    await ExchangeRate.create({
      base_currency: baseCurrency,
      rates,
      date: sourceUpdatedAt,
    });

    await CurrentExchangeRate.findOneAndUpdate(
      { base_currency: baseCurrency },
      {
        $set: {
          date: sourceUpdatedAt,
          rates,
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    await AvailableCurrencies.updateOne(
      {},
      {
        $set: {
          [`currentRates.${baseCurrency}`]: {
            date: sourceUpdatedAt,
            rates,
            updatedAt: sourceUpdatedAt,
          },
        },
      },
      { upsert: true }
    );

    taskLogger.info(
      `Tasas de cambio para ${baseCurrency} guardadas exitosamente. Total de tasas: ${rates.length}.`
    );
  } catch (error) {
    handleApiError(error, baseCurrency);
  }
}

/**
 * Actualiza la lista de monedas disponibles.
 */
async function updateCurrencyList() {
  try {
    const currencies = await CurrentExchangeRate.distinct('base_currency');

    await AvailableCurrencies.updateOne(
      {},
      { $set: { currencies } },
      { upsert: true }
    );

    taskLogger.info('Lista de monedas disponibles actualizada exitosamente.');
  } catch (error) {
    taskLogger.error(`Error al actualizar la lista de monedas disponibles: ${error.message}`);
  }
}

/**
 * Cron job para actualizar tasas de cambio.
 */
async function updateExchangeRates() {
  const now = Date.now();
  if (exchangeRatesRunning) {
    if (now - exchangeRatesRunStartedAt < MAX_RUN_DURATION_MS) {
      taskLogger.warn('La actualización de tasas ya está en ejecución. Saltando nueva ejecución.');
      return { started: false, reason: 'already-running' };
    }
    taskLogger.warn('Una ejecución previa de tasas excedió el tiempo máximo. Se inicia una nueva.');
  }

  const runId = ++exchangeRatesRunId;
  exchangeRatesRunning = true;
  exchangeRatesRunStartedAt = now;
  taskLogger.info(`|| Inicio de la extracción de tasas de cambio ||`);
  let failedCurrencies = 0;
  let rateLimited = false;

  try {
    const selectedCurrencies = await getSelectedCurrencies();

    for (const baseCurrency of selectedCurrencies) {
      const recentlyFetched = await isCurrencyRecentlyFetched(baseCurrency);

      if (recentlyFetched) {
        taskLogger.info('Saltando...');
        continue;
      }

      try {
        await fetchExchangeRatesForCurrency(baseCurrency);
      } catch (error) {
        if (error.status === RATE_LIMIT_ERROR) {
          taskLogger.warn(`Error 429 detectado. El proceso de extracción se detubo debido al límite de peticiones.`);
          rateLimited = true;
          break;
        } else {
          failedCurrencies += 1;
          taskLogger.error(`Error inesperado al procesar ${baseCurrency}: ${error.message}`);
          console.error(`Error inesperado al procesar ${baseCurrency}. Consulta los logs para más detalles.`);
        }
      }
    }

    // Actualizar la lista de monedas disponibles
    await updateCurrencyList();
  } catch (error) {
    taskLogger.error(`Error durante la actualización de tasas de cambio: ${error.message}`);
    console.error('Error durante la actualización de tasas de cambio. Consulta los logs para más detalles.');
    failedCurrencies += 1;
  } finally {
    if (runId === exchangeRatesRunId) {
      exchangeRatesRunning = false;
    }
  }
  return {
    started: true,
    completed: failedCurrencies === 0 && !rateLimited,
    reason: rateLimited ? 'rate-limited' : (failedCurrencies > 0 ? 'partial-failure' : null),
    failedCurrencies,
  };
}

const runExchangeRates = taskErrorHandler(updateExchangeRates);

// Programar el cron job (cada hora)
const scheduleExchangeRates = () => {
  if (exchangeRatesTask) {
    exchangeRatesTask.stop();
  }

  exchangeRatesTask = cron.schedule(CRON_SCHEDULE, runExchangeRates);

  // Sincronizacion inicial para evitar ventanas largas tras reinicios.
  runExchangeRates();

  return exchangeRatesTask;
};

const stopExchangeRates = () => {
  if (exchangeRatesTask) {
    exchangeRatesTask.stop();
    if (typeof exchangeRatesTask.destroy === 'function') {
      exchangeRatesTask.destroy();
    }
    exchangeRatesTask = null;
  }
};

module.exports = {
  updateExchangeRates: runExchangeRates,
  runExchangeRatesTask: updateExchangeRates,
  scheduleExchangeRates,
  stopExchangeRates,
};
