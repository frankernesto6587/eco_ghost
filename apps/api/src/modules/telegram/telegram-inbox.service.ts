import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { sealInbox } from './telegram-crypto';
import { parseTelegramUpdate, updateActor } from './telegram-update';

@Injectable()
export class TelegramInboxService {
  constructor(private readonly prisma: PrismaService) {}

  async enqueue(input: unknown) {
    const update = parseTelegramUpdate(input);
    if (!update) return;
    // El webhook responde solo después del INSERT durable, incluso si el bot está ocupado.
    await this.prisma.telegramInbox.createMany({
      data: [{ updateId: BigInt(update.update_id), payload: sealInbox(update), ...updateActor(update) }],
      skipDuplicates: true,
    });
  }
}
