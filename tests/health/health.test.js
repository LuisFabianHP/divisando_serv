const express = require('express');
const request = require('supertest');

jest.mock('@config/database', () => ({
    getConnectionStatus: jest.fn().mockResolvedValue({
        readyState: 1,
        circuitBreakerOpen: false,
        host: 'test-mongo',
        ping: 1,
        consecutiveFailures: 0,
    }),
}));

const healthRoutes = require('../../routes/healthRoutes');

describe('Health endpoints', () => {
    const originalApiKey = process.env.API_KEY;
    const originalWebsiteUrl = process.env.PUBLIC_WEBSITE_URL;
    let app;

    beforeAll(() => {
        process.env.API_KEY = 'health-api-key';
        process.env.PUBLIC_WEBSITE_URL = 'https://divisando.com';
        app = express();
        app.use('/', healthRoutes);
        app.use('/api', healthRoutes);
    });

    afterAll(() => {
        if (originalApiKey === undefined) {
            delete process.env.API_KEY;
        } else {
            process.env.API_KEY = originalApiKey;
        }

        if (originalWebsiteUrl === undefined) {
            delete process.env.PUBLIC_WEBSITE_URL;
        } else {
            process.env.PUBLIC_WEBSITE_URL = originalWebsiteUrl;
        }
    });

    test.each(['/health', '/api/health'])(
        'allows %s with a valid API key',
        async (path) => {
            const response = await request(app)
                .get(path)
                .set('x-api-key', 'health-api-key');

            expect(response.status).toBe(200);
            expect(response.body).toEqual({ success: true, status: 'ok' });
        },
    );

    test.each(['/health', '/api/health'])(
        'redirects %s when the API key is missing',
        async (path) => {
            const response = await request(app).get(path);

            expect(response.status).toBe(302);
            expect(response.headers.location).toBe('https://divisando.com');
        },
    );

    test.each(['/health', '/api/health'])(
        'redirects %s when the API key is invalid',
        async (path) => {
            const response = await request(app)
                .get(path)
                .set('x-api-key', 'invalid-key');

            expect(response.status).toBe(302);
            expect(response.headers.location).toBe('https://divisando.com');
        },
    );
});
