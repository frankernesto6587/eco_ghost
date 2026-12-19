import { BadRequestException, Type, ValidationPipe } from '@nestjs/common';
import { checkedEdits } from './corrections';
import { ApprovalQueryDto, CorrectionVersionDto, ProposeCorrectionDto, RejectCorrectionDto } from './dto';

describe('Contrato web de correcciones', () => {
  const pipe = new ValidationPipe({
    transform: true, transformOptions: { enableImplicitConversion: true },
    whitelist: true, forbidNonWhitelisted: true,
  });
  const body = <T>(metatype: Type<T>, value: unknown) => pipe.transform(value, { type: 'body', metatype });

  it.each([['true', true], ['false', false]] as const)('interpreta includeCorrections=%s', async (input, expected) => {
    const query = await pipe.transform({ includeCorrections: input, status: 'PENDING,REJECTED' },
      { type: 'query', metatype: ApprovalQueryDto });
    expect(query).toMatchObject({ includeCorrections: expected, status: ['PENDING', 'REJECTED'] });
  });

  it('conserva los centavos, permite quitar la categoría y descarta campos ausentes', async () => {
    const edits = { amount: 1089, categoryId: null, notes: '' };
    const dto = await body(ProposeCorrectionDto, { edits, version: 7 });
    expect(checkedEdits(dto.edits, 'EXPENSE')).toStrictEqual(edits);
  });

  it.each([
    { version: 1, edits: { amount: true } },
    { version: 1, edits: { toAmount: false } },
    { version: 1, edits: { type: 'INCOME' } },
    { version: 1, edits: { status: 'APPROVED' } },
    { version: 1, edits: { amount: 1, orgId: 'otra' } },
    { version: 1, edits: { accountId: 'cuenta', aiAssisted: false } },
    { version: 1, edits: {}, baseVersion: 1 },
    { version: 1, edits: [] },
    { version: 1 },
    { edits: { amount: 1 } },
  ])('rechaza una propuesta no válida (%j)', async value => {
    await expect(body(ProposeCorrectionDto, value)).rejects.toThrow(BadRequestException);
  });

  it.each([true, '1', 0, undefined, 3.14])('exige una versión entera válida en cada decisión (%j)', async version => {
    await expect(body(CorrectionVersionDto, { version })).rejects.toThrow(BadRequestException);
    await expect(body(RejectCorrectionDto, { version, reason: 'Error de cuenta' })).rejects.toThrow(BadRequestException);
  });

  it('impide cambiar el contenido al decidir', async () => {
    await expect(body(CorrectionVersionDto, { version: 1, edits: { amount: 99 } })).rejects.toThrow(BadRequestException);
    expect(() => checkedEdits({ amount: null }, 'INCOME')).toThrow(BadRequestException);
    expect(() => checkedEdits({ description: '   ' }, 'EXPENSE')).toThrow(BadRequestException);
  });
});
