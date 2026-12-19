import { Controller, Get, Header, Injectable, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { AssistantInput, Role } from '@prisma/client';
import { createHash } from 'node:crypto';
import { CurrentUser, OrgId, Roles } from '../../../common/decorators';
import { RolesGuard } from '../../../common/guards';
import { canApprove } from '../../../common/tx-filters';
import { ApprovalsService } from '../../approvals/approvals.service';
import { seal, signedButton, tokenDigest, unseal, verifiedButton } from '../../telegram/telegram-crypto';
import { TelegramCallback, TelegramFile } from '../../telegram/telegram-update';
import { TelegramClient, TelegramError } from '../../telegram/telegram.client';
import { Access, Configuration, scope } from '../configuration';
import { Insights } from '../insights';
import { money } from '../operations';
import { answerDocument, DocumentEvidence, evidence } from './evidence';
import { corroborate, receiptIntent } from './intent';
import { PdfReadError, readPdf } from './pdf-reader';

const lifespan = 15 * 60_000;
const unavailable = 'No tengo ese PDF activo. Reenvíalo en privado con la pregunta o envía el audio después.';
const stale = 'El PDF o la solicitud han cambiado o caducado. Revisa el gasto antes de continuar.';
const readOnly = 'Esta consulta solo lee el PDF. Para proponer movimientos usa /importar. Las aprobaciones se revisan por separado.';
type Offer = { entryId: string; version: number; messageId: number; preparedAt?: number };
type Context = { binding: string; receipt: DocumentEvidence; sent: number[]; offer?: Offer; awaitingAmount?: boolean };
type Source = Pick<AssistantInput, 'id' | 'messageId' | 'documentVersion'>;
type Session = Source & { expires: Date; context: Context };
type Proposal = Pick<Offer, 'entryId' | 'version'> & { description: string; notes: string; expiresAt: string };

function binding(a: Access, id: string) {
  return tokenDigest(JSON.stringify(['receipt-v1', id, a.orgId, a.userId, a.role, String(a.telegramId),
    String(a.chatId), a.threadId, a.activatedAt, a.preference?.consentAt, a.preference?.consentScope]));
}

const privateChat = (a: Access) => a.consent && a.chatId > 0n && a.telegramId === a.chatId && !a.threadId;
const matches = (s: Session, reply: number) => s.messageId === reply || s.context.sent.includes(reply);

@Injectable()
export class DocumentConversation {
  constructor(
    private readonly config: Configuration,
    private readonly client: TelegramClient,
    private readonly approvals: ApprovalsService,
    private readonly insights: Insights,
  ) {}

  private async sessions(a: Access): Promise<Session[]> {
    if (!privateChat(a) || !a.settings.retentionHours) return [];
    const rows = await this.config.db.assistantInput.findMany({
      where: { ...scope(a), state: 'DONE', documentExpiresAt: { gt: new Date() }, documentContext: { not: null } },
      orderBy: { messageId: 'desc' }, take: 8,
      select: { id: true, messageId: true, documentContext: true, documentExpiresAt: true, documentVersion: true },
    });
    return rows.flatMap(({ id, messageId, documentContext, documentExpiresAt, documentVersion }) => {
      if (!documentContext || !documentExpiresAt) return [];
      try {
        const context = unseal(documentContext) as Context;
        if (context.binding !== binding(a, id)) return [];
        return [{ id, messageId, documentVersion, expires: documentExpiresAt, context }];
      } catch {
        // Rotación de clave o contenido ilegible. Nunca recuperar con permisos anteriores.
        return [];
      }
    });
  }

  async hasReply(a: Access, reply: number) {
    return (await this.sessions(a)).some(s => matches(s, reply));
  }

  private async finish(a: Access, input: AssistantInput, event: 'RESOLVED' | 'CLARIFY' | 'PARTIAL') {
    await this.config.db.assistantInput.update({
      where: { id: input.id }, data: { state: 'DONE', extraction: null },
    });
    await this.insights.record(a, input.id, 'receipt', event);
  }

  private async explain(a: Access, input: AssistantInput, message: string) {
    await this.config.recheck(a);
    await this.client.send(a.chatId, message, { replyTo: input.messageId });
    await this.finish(a, input, 'CLARIFY');
    return true;
  }

  async receive(a: Access, input: AssistantInput, file: TelegramFile, caption: string) {
    if (!privateChat(a)) return;
    await this.config.recheck(a);
    // Marcar también los fallos para no reutilizar por error un documento anterior.
    await this.config.db.assistantInput.update({
      where: { id: input.id }, data: { documentRef: 'receipt:unread' },
    });
    const limit = 4 * 1024 * 1024;
    let doc: DocumentEvidence, hash: string;
    try {
      if ((file.file_size ?? 0) > limit) throw new PdfReadError('LIMIT');
      const bytes = await this.client.download(file.file_id, limit);
      try {
        hash = createHash('sha256').update(bytes).digest('hex');
        const { pages, ocr } = await readPdf(bytes);
        doc = evidence(pages, ocr);
      } finally {
        bytes.fill(0);
      }
    } catch (e) {
      if (e instanceof PdfReadError) return this.explain(a, input, e.message);
      if (e instanceof TelegramError && !e.retryable)
        return this.explain(a, input, 'No pude descargar el PDF. Comprueba el archivo y el límite de 4 MB.');
      throw e;
    }
    await this.config.recheck(a);
    const expires = new Date(Math.min(input.expiresAt.getTime(), input.createdAt.getTime() + lifespan));
    const context = { binding: binding(a, input.id), receipt: doc, sent: [] };
    await this.config.db.assistantInput.update({
      where: { id: input.id }, data: { documentRef: 'receipt:' + hash },
    });
    await this.respond(a, input, { ...input, context, expires }, caption);
  }

  async follow(a: Access, input: AssistantInput, text: string, replyToDocument: boolean) {
    if (!privateChat(a)) return false;
    const intent = receiptIntent(text);
    if (!replyToDocument && !intent.doc && !intent.continuation && !intent.correction && !text.startsWith('/documento')) return false;
    const documents = await this.sessions(a);
    const addressed = replyToDocument || intent.doc || text.startsWith('/documento');
    if (!addressed && !documents.length) return false;
    if (!addressed && intent.correction && !documents.some(s => s.context.awaitingAmount)) return false;
    let selected: Session | undefined;
    if (input.replyTo) {
      if (!replyToDocument) return false; // La respuesta pertenece a un informe.
      selected = documents.find(s => matches(s, input.replyTo!));
    } else {
      const latest = await this.config.db.assistantInput.findFirst({
        where: { ...scope(a), messageId: { lt: input.messageId } }, orderBy: { messageId: 'desc' },
        select: { messageId: true, documentRef: true },
      });
      if (!addressed && (!latest || !documents.some(s => matches(s, latest.messageId)))) return false;
      // Si el PDF más reciente falló, pedir un nuevo envío o una respuesta
      // al original. Ninguna pregunta posterior debe recuperar otro adjunto por accidente.
      const source = latest?.documentRef?.startsWith('receipt:') ? latest :
        await this.config.db.assistantInput.findFirst({
          where: { ...scope(a), messageId: { lt: input.messageId }, documentRef: { startsWith: 'receipt:' } },
          orderBy: { messageId: 'desc' }, select: { messageId: true, documentRef: true },
        });
      if (source?.documentRef === 'receipt:unread' || (source && source.messageId !== documents[0]?.messageId))
        return this.explain(a, input, unavailable);
      if (documents.length > 1)
        return this.explain(a, input, 'Hay varios PDF activos. Responde directamente al archivo que quieres consultar.');
      selected = documents[0];
    }
    if (!selected || selected.messageId >= input.messageId) return this.explain(a, input, unavailable);
    await this.respond(a, input, selected, text);
    return true;
  }

  private async respond(a: Access, input: AssistantInput, session: Session, text: string) {
    const { context, expires } = session;
    const doc = context.receipt;
    const intent = receiptIntent(text);
    const forbidden = intent.forbidden;
    const preview = intent.preview || (context.awaitingAmount && intent.correction);
    delete context.awaitingAmount;
    if (preview || forbidden) delete context.offer;
    const first = input.id === session.id;
    const retain = !!a.settings.retentionHours && expires > new Date();
    const lines: string[] = [];
    let offer: Offer | undefined;
    let clarify = false;
    if (forbidden) {
      lines.push(readOnly);
      clarify = true;
    } else if (preview) {
      const warning = corroborate(doc, text);
      const match = !warning && doc.totalCents && doc.currency
        ? await this.approvals.matchReceipt(a.orgId, a, doc.totalCents, doc.currency) : null;
      if (warning || !match || match === 'multiple') {
        if (warning && doc.totalCents && doc.currency && doc.summary && retain) {
          context.awaitingAmount = true;
          lines.push('¿Qué importe y moneda figuran en el gasto pendiente? Puedes responder solo con esa cifra y moneda.');
        }
        lines.push(warning ?? (match === 'multiple'
          ? 'Hay varios gastos pendientes con ese importe y moneda. Revisa las solicitudes en Eco antes de elegir.'
          : 'No encontré un gasto pendiente visible con el mismo importe y moneda.'));
        clarify = true;
      } else {
        lines.push('Gasto pendiente · ' + money(doc.totalCents!) + ' ' + doc.currency + ' · ' + match.day,
          'Descripción sugerida · ' + doc.summary, 'Detalle para añadir a notas', doc.detail, ...doc.warnings);
        if (retain && match.reviewer) {
          offer = { entryId: match.id, version: match.version, messageId: 0 };
          lines.push('Preparar solo te muestra la sugerencia en Aprobaciones → Corregir y aprobar. El gasto seguirá pendiente.');
        } else lines.push('El gasto sigue pendiente. Puedes revisar esta sugerencia con quien tenga permiso para aprobar.');
      }
      if (clarify) lines.push(answerDocument(doc, 'descripción'), 'No cambié ninguna solicitud.');
    } else {
      lines.push(answerDocument(doc, text));
    }
    if (first) lines.push(retain
      ? 'Puedes preguntar por texto o audio durante 15 minutos. /olvidar borra este contexto. No se registró ningún gasto.'
      : 'La retención está desactivada. Envía el PDF con la pregunta en el pie del archivo.');
    await this.config.recheck(a);
    if (!first && expires <= new Date()) return this.explain(a, input, unavailable);
    const version = session.documentVersion + 1;
    const sent = await this.client.send(a.chatId, lines.filter(Boolean).join('\n\n'), {
      replyTo: input.messageId,
      ...(offer && { buttons: [[{
        text: 'Preparar en la web',
        callback_data: signedButton(context.binding, 'a:pdf:' + session.messageId + ':' + version),
      }]] }),
    });
    if (retain) {
      if (offer) context.offer = { ...offer, messageId: sent.message_id };
      context.sent = [...context.sent, input.messageId, sent.message_id].slice(-20);
      // Las consultas de detalle no invalidan el botón firmado de la última propuesta.
      await this.config.db.assistantInput.updateMany({
        where: { ...scope(a), id: session.id, documentVersion: session.documentVersion,
          ...(!first && { documentExpiresAt: { gt: new Date() } }) },
        data: { documentContext: seal(context), documentExpiresAt: expires,
          documentVersion: first || preview || forbidden ? version : session.documentVersion },
      });
    }
    await this.finish(a, input, clarify ? 'CLARIFY' : doc.verified ? 'RESOLVED' : 'PARTIAL');
  }

  private async proposal(a: Access, s: Session): Promise<Proposal | undefined> {
    const { offer, receipt: d } = s.context;
    if (!offer || !d.currency || !d.totalCents || !d.summary || !canApprove(a.role)) return;
    const match = await this.approvals.matchReceipt(a.orgId, a, d.totalCents, d.currency);
    if (!match || match === 'multiple' || !match.reviewer || match.version !== offer.version ||
        match.id !== offer.entryId || s.expires <= new Date()) return;
    const detail = 'Detalle del PDF\n' + d.detail;
    return { entryId: match.id, version: match.version, description: d.summary,
      notes: match.notes?.includes(detail) ? match.notes : [match.notes, detail].filter(Boolean).join('\n\n'),
      expiresAt: s.expires.toISOString() };
  }

  async click(a: Access, cq: TelegramCallback) {
    const reject = () => this.client.answerCallback(cq.id, stale);
    if (!privateChat(a) || cq.message.chat.type !== 'private' || BigInt(cq.from.id) !== a.telegramId ||
        BigInt(cq.message.chat.id) !== a.chatId) return reject();
    const session = (await this.sessions(a)).find(s => s.context.offer?.messageId === cq.message.message_id);
    const offer = session?.context.offer;
    if (!session || !offer || offer.preparedAt ||
        verifiedButton(session.context.binding, cq.data) !== 'a:pdf:' + session.messageId + ':' + session.documentVersion ||
        !await this.proposal(a, session)) return reject();
    await this.config.recheck(a);
    offer.preparedAt = Date.now();
    const { count } = await this.config.db.assistantInput.updateMany({
      where: { ...scope(a), id: session.id, documentVersion: session.documentVersion, documentExpiresAt: { gt: new Date() } },
      data: { documentContext: seal(session.context), documentVersion: { increment: 1 } },
    });
    await this.client.answerCallback(cq.id, count
      ? 'Sugerencia disponible en la web. Abre Aprobaciones → Corregir y aprobar. El gasto sigue pendiente.' : stale);
  }

  async proposals(orgId: string, userId: string): Promise<Proposal[]> {
    const route = await this.config.db.assistantRoute.findFirst({
      where: { orgId, privateUserId: userId }, select: { chatId: true },
    });
    if (!route) return [];
    const a = await this.config.access({ chatId: route.chatId, telegramId: route.chatId, threadId: 0 });
    if (!a || !privateChat(a) || a.orgId !== orgId || a.userId !== userId || !canApprove(a.role)) return [];
    const results = new Map<string, Proposal>();
    const sessions = await this.sessions(a);
    sessions.sort((x, y) => (y.context.offer?.preparedAt ?? 0) - (x.context.offer?.preparedAt ?? 0));
    for (const s of sessions) {
      if (!s.context.offer?.preparedAt || results.has(s.context.offer.entryId)) continue;
      const proposal = await this.proposal(a, s);
      if (proposal) results.set(proposal.entryId, proposal);
    }
    await this.config.recheck(a);
    return [...results.values()];
  }
}

@ApiTags('assistant')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Controller('assistant')
export class DocumentProposalsController {
  constructor(private readonly documents: DocumentConversation) {}

  @Get('document-proposals')
  @Header('Cache-Control', 'private, no-store')
  @Roles(Role.OWNER, Role.ADMIN)
  list(@OrgId() orgId: string, @CurrentUser('id') userId: string) {
    return this.documents.proposals(orgId, userId);
  }
}
