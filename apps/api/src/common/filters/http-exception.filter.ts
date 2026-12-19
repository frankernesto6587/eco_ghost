import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { FastifyReply, FastifyRequest } from 'fastify';

const openAiPath = /(?:^|\/)assistant\/openai(?:\/|$)/i;

function isOpenAiRequest(request: FastifyRequest) {
  // Un JSON inválido o una barra final pueden fallar antes de ejecutar el
  // controlador. La URL real también cubre el 404 de Fastify con prefijos distintos.
  return [request.routeOptions?.url, request.url, request.raw?.url].some((url) => {
    if (!url) return false;
    const path = url.split(/[?#]/, 1)[0];
    if (openAiPath.test(path)) return true;
    try {
      return openAiPath.test(decodeURIComponent(path));
    } catch {
      return false;
    }
  });
}

const openAiMessages: Partial<Record<number, string>> = {
  400: 'Revisa el formato de la solicitud y la clave de OpenAI.',
  401: 'Revisa tu sesión y vuelve a intentarlo.',
  403: 'Solo el propietario de la organización puede gestionar la clave de OpenAI.',
  404: 'No se encontró la configuración de OpenAI solicitada.',
  409: 'La configuración cambió. Actualiza los ajustes antes de volver a intentarlo.',
  413: 'La solicitud es demasiado grande. Revisa los datos enviados.',
  415: 'Envía los datos en formato JSON.',
  422: 'Comprueba que la clave de OpenAI sea válida.',
  429: 'Demasiados intentos. Espera antes de volver a probar.',
  503: 'La configuración de OpenAI no está disponible. Consulta al administrador del servidor.',
};

/** Global exception filter that normalizes error responses */
@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<FastifyReply>();

    if (isOpenAiRequest(ctx.getRequest<FastifyRequest>())) {
      // Nunca reflejar el cuerpo, la URL, el nombre del error ni el diagnóstico
      // de Prisma, del analizador JSON o del proveedor en esta ruta.
      const statusCode = exception instanceof HttpException ? exception.getStatus() : HttpStatus.INTERNAL_SERVER_ERROR;
      response.header('Cache-Control', 'private, no-store').status(statusCode).send({
        statusCode,
        message: openAiMessages[statusCode] ?? 'No se pudo gestionar la clave de OpenAI. Vuelve a intentarlo.',
        error: 'OpenAIConfigurationError',
      });
      return;
    }

    let statusCode = HttpStatus.INTERNAL_SERVER_ERROR;
    let message = 'Internal server error';
    let error = 'InternalServerError';

    if (exception instanceof HttpException) {
      statusCode = exception.getStatus();
      const exResponse = exception.getResponse();

      if (typeof exResponse === 'string') {
        message = exResponse;
      } else if (typeof exResponse === 'object' && exResponse !== null) {
        const resp = exResponse as Record<string, unknown>;
        message = (resp.message as string) || message;
        error = (resp.error as string) || error;
      }

      error = exception.name || error;
    } else if (exception instanceof Error) {
      message = exception.message;
    }

    response.status(statusCode).send({
      statusCode,
      message,
      error,
    });
  }
}
