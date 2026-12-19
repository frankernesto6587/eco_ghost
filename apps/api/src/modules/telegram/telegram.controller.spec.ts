import { ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { TelegramController } from './telegram.controller';
import { TelegramInboxService } from './telegram-inbox.service';

function controller(secret: string | undefined) {
  const service = { enqueue: jest.fn().mockResolvedValue(undefined) };
  const config = { get: (_key: string, def: string) => secret ?? def } as unknown as ConfigService;
  return { ctrl: new TelegramController(service as unknown as TelegramInboxService, config), service };
}

describe('TelegramController webhook', () => {
  it('accepts an update with the right secret', async () => {
    const { ctrl, service } = controller('s3cret');
    await expect(ctrl.webhook({ update_id: 1 }, 's3cret')).resolves.toEqual({ ok: true });
    expect(service.enqueue).toHaveBeenCalled();
  });

  it('rejects a wrong or missing secret', async () => {
    const { ctrl, service } = controller('s3cret');
    await expect(ctrl.webhook({ update_id: 1 }, 'nope')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(ctrl.webhook({ update_id: 1 })).rejects.toBeInstanceOf(ForbiddenException);
    expect(service.enqueue).not.toHaveBeenCalled();
  });

  it('fails closed when no secret is configured', async () => {
    const { ctrl, service } = controller(undefined);
    await expect(ctrl.webhook({ update_id: 1 })).rejects.toBeInstanceOf(ForbiddenException);
    expect(service.enqueue).not.toHaveBeenCalled();
  });

  it('does not acknowledge a failed enqueue or leak the storage error', async () => {
    const { ctrl, service } = controller('test');
    service.enqueue.mockRejectedValueOnce(new Error('sensitive error'));
    const result = ctrl.webhook({ update_id: 1 }, 'test');
    await expect(result).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(result).rejects.toThrow('Telegram inbox unavailable');
  });

  it('no longer exposes webhook-info or set-webhook', () => {
    expect((TelegramController.prototype as any).getWebhookInfo).toBeUndefined();
    expect((TelegramController.prototype as any).setWebhook).toBeUndefined();
  });
});
