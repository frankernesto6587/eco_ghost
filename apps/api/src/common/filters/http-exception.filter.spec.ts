import { BadRequestException, Body, Controller, ForbiddenException, Get, HttpException, Patch } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { GlobalExceptionFilter } from './http-exception.filter';

const privateValue = 'valor-sintetico-no-publicable';
const endpoint = '/api/v1/assistant/openai';
const controllerCalled = jest.fn();

@Controller('assistant')
class FixtureController {
  @Patch('openai')
  save(@Body() data: { key: string; status?: number }) {
    controllerCalled();
    if (data.status) {
      const exception = new HttpException({ message: ['rechazada', data.key], error: data.key }, data.status);
      exception.name = data.key;
      throw exception;
    }
    throw new Error('Error de persistencia: ' + data.key);
  }

  @Get('openai')
  status() {
    throw new ForbiddenException(privateValue);
  }

  @Get('openai-models')
  models() {
    throw new BadRequestException('Mensaje público existente');
  }
}

describe('Errores de configuración de OpenAI', () => {
  let app: NestFastifyApplication;
  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [FixtureController],
      providers: [{ provide: APP_FILTER, useClass: GlobalExceptionFilter }],
    }).compile();
    app = module.createNestApplication<NestFastifyApplication>(new FastifyAdapter({ bodyLimit: 256 }), { logger: false });
    app.setGlobalPrefix('api/v1');
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });
  afterAll(async () => app?.close());
  beforeEach(() => controllerCalled.mockClear());

  function check(response: { statusCode: number; headers: Record<string, unknown>; body: string }, statusCode: number) {
    expect(response.statusCode).toBe(statusCode);
    expect(response.headers['cache-control']).toBe('private, no-store');
    expect(JSON.stringify(response.headers)).not.toContain(privateValue);
    expect(response.body).not.toContain(privateValue);
    expect(JSON.parse(response.body)).toEqual({
      statusCode, error: 'OpenAIConfigurationError', message: expect.any(String),
    });
  }

  it.each([400, 401, 403, 409, 422, 429, 502, 503])('conserva HTTP %i sin copiar detalles del error', async (status) => {
    const response = await app.inject({ method: 'PATCH', url: endpoint, payload: { key: privateValue, status } });
    check(response, status);
    expect(controllerCalled).toHaveBeenCalledTimes(1);
  });

  it('oculta errores internos y de permisos tanto al guardar como al leer el estado', async () => {
    const url = endpoint + '?extra=' + privateValue;
    check(await app.inject({ method: 'PATCH', url, payload: { key: privateValue } }), 500);
    const refused = await app.inject({ method: 'GET', url });
    check(refused, 403);
    expect(refused.body).toContain('propietario');
  });

  it.each([
    [400, 'application/json', '{"key":"' + privateValue + '"'],
    [413, 'application/json', JSON.stringify({ key: privateValue.repeat(16) })],
    [415, 'application/xml', privateValue],
  ] as const)('protege un fallo HTTP %i anterior al controlador de Nest', async (status, type, payload) => {
    const response = await app.inject({
      method: 'PATCH', url: endpoint + '?test=true', headers: { 'content-type': type }, payload,
    });
    check(response, status);
    expect(controllerCalled).not.toHaveBeenCalled();
  });

  it.each(['/assistant/openai', '/api/assistant/openai/', '/otro/v3/assistant/openai', endpoint + '/', '/assistant/%6fpenai'])(
    'protege también la URL no resuelta %s',
    async (path) => {
      const response = await app.inject({ method: 'GET', url: path + '?extra=' + privateValue });
      check(response, 404);
    },
  );

  it('mantiene los mensajes de las demás rutas y no interpreta parámetros como rutas', async () => {
    const response = await app.inject({ method: 'GET', url: endpoint + '-models?return=/assistant/openai' });
    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body)).toMatchObject({ message: 'Mensaje público existente', error: 'BadRequestException' });
  });
});
