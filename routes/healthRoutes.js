const express = require('express');
const router = express.Router();
const { getConnectionStatus } = require('@config/database');

const redirectUnauthorizedHealthRequest = (req, res, next) => {
    const apiKey = process.env.API_KEY;
    const providedApiKey = req.headers['x-api-key'];

    if (apiKey && providedApiKey === apiKey) {
        return next();
    }

    return res.redirect(302, process.env.PUBLIC_WEBSITE_URL || 'https://divisando.com');
};

router.use('/health', redirectUnauthorizedHealthRequest);

router.get('/health', async (req, res) => {
    try {
        const dbStatus = await getConnectionStatus();
        const isHealthy = dbStatus.readyState === 1 && !dbStatus.circuitBreakerOpen;
        const statusCode = isHealthy ? 200 : 503;

        res.status(statusCode).json({
            success: isHealthy,
            status: isHealthy ? 'ok' : 'degraded',
            ...(isHealthy ? {} : { error: 'servicio_no_disponible' }),
        });
    } catch (error) {
        res.status(503).json({
            success: false,
            status: 'error',
            error: 'servicio_no_disponible',
        });
    }
});

router.get('/health/database', async (req, res) => {
    try {
        const dbStatus = await getConnectionStatus();
        
        const isHealthy = dbStatus.readyState === 1 && !dbStatus.circuitBreakerOpen;
        const statusCode = isHealthy ? 200 : 503;
        
        res.status(statusCode).json({
            success: isHealthy,
            status: isHealthy ? "healthy" : "unhealthy",
            database: {
                connected: dbStatus.readyState === 1,
                host: dbStatus.host,
                latency: dbStatus.ping ? `${dbStatus.ping}ms` : 'N/A',
                circuitBreaker: dbStatus.circuitBreakerOpen ? 'OPEN' : 'CLOSED',
                consecutiveFailures: dbStatus.consecutiveFailures
            },
            timestamp: new Date().toISOString()
        });
    } catch (error) {
        res.status(503).json({
            success: false,
            status: "error",
            error: "servicio_no_disponible",
            timestamp: new Date().toISOString()
        });
    }
});

module.exports = router;
